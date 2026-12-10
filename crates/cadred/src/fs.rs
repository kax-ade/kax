//! `fs.*`, wired — the `FsManager` half of `host.ts`'s `createSessionHostHandle`.
//!
//! Two things live here, and they are the two things only a composition root can supply.
//!
//! # 1. The policy, because nowhere else knows both halves of it
//!
//! `cadre_fs::FsAuthorizer` takes a **grant source** and a **role resolver**, and deny-by-default is
//! not a nicety: an `FsManager` built without an authorizer refuses every root-scoped operation —
//! stat, read, write, mkdir, delete, rename — to *everyone*, including this machine's own user.
//! Only browsing survives, so the symptom of forgetting this is an Explorer that lists a tree and
//! then cannot open a single file in it.
//!
//! The grants are the objects the daemon already has ids for, and nothing here invents a scope:
//!
//! - **projects** the user added, from [`ProjectManager::list_projects`];
//! - **worktrees**, from [`ProjectManager::known_worktrees`] — *their own grant*, not a corollary of
//!   their project, because a sidecar worktree lives under `~/.cadre/worktrees`, outside every
//!   project directory. Without it a file in one is refused before a session starts there and again
//!   after it ends, and the session cwd below covers only the window in between. Granting
//!   `worktrees/` itself was rejected: one grant covering every worktree of every project is
//!   precisely the "no way to grant `**`" the model forbids;
//! - **session cwds**, from [`SessionManager::list_session_summaries`].
//!
//! There is deliberately **no** checkout source, matching the TypeScript: a checkout is a relay/org
//! object, and every client path that creates one registers its path as a daemon project first — so
//! a checkout reaches this list *as a project*, already granted.
//!
//! Every source is re-read per request (that is what `FsRootsSource` is), so a project added
//! mid-session is usable immediately and one removed stops being usable immediately.
//!
//! The role resolver is `local_owner_role_resolver` over the session manager's share table: a
//! connection that did not arrive over a relay uplink is this machine's own user and gets `owner`;
//! everything else is a relay principal whose id the relay stamped, with no fallback.
//!
//! ## What that rule rests on, since it is not visible from here
//!
//! "Did not arrive over a relay uplink" is decided from the **connection-id namespace** (`relay:…`,
//! minted by `RelayForwarder` and unspoofable because ids are assigned by whichever transport
//! accepted the socket) and **not** from the server-measured locality flag. An independent review
//! read that as an authorization hole — a non-local client reaching this daemon would be handed
//! `owner` on the filesystem — and it is worth writing down exactly why it is not, and exactly what
//! it depends on:
//!
//! - `TransportServer` binds **`127.0.0.1` and nothing else** (`cadre-transport/src/server.rs`), so
//!   no non-loopback peer can reach this surface at all. The locality flag exists on
//!   `cadre_transport::ReplyContext` for the capability that needs *both* facts — a plain shell
//!   terminal, see [`crate::shell`] — and is the second of two independent checks there.
//! - `cadre_fs::ReplyContext` has no `local`, deliberately: that crate's seam is two methods wide.
//!   So this rule could not consult locality without widening a trait in another crate, and the
//!   TypeScript daemon decides it the same way.
//!
//! The consequence to carry forward, rather than a defect to fix here: **the day this daemon binds
//! anything but loopback, the filesystem surface silently becomes owner-accessible to whoever can
//! reach the port.** The place to close it is `cadre-fs` — a `local` on its requester, checked
//! beside the relay-prefix test — not a check bolted on at this call site, which would leave the
//! authorizer still willing to answer `owner` when asked directly.
//!
//! # 2. The transport seam `cadre-fs` declined to depend on
//!
//! `cadre_fs::reply::ReplyContext` exists because that crate needs two methods and a struct from a
//! transport, and inverting the dependency would drag a socket into a crate whose tests need none.
//! Its header says: "When a transport crate arrives it implements this trait rather than this crate
//! depending on it." [`FsContext`] is that implementation — and it is here rather than in
//! `cadre-transport` because `cadre-transport` does not depend on `cadre-fs` either, and should not:
//! the WebSocket server has no business knowing what a filesystem grant is.
//!
//! ## The one divergence, stated because it is observable in principle
//!
//! `cadre_fs::ReplyContext::identity` returns a **borrow**, and `cadre_transport::ReplyContext`
//! stores its identity behind a mutex and hands out a clone (a repeat `client.hello` renames a live
//! connection). A borrow cannot be produced from a mutex, so [`FsContext`] snapshots the identity
//! when it is built, which is once per command.
//!
//! Where that could matter is `fs.writeFile`, whose context outlives its command: the bytes arrive
//! as binary frames afterwards, and `complete_write` re-authorizes with the stored context. So a
//! connection that re-introduced itself as a *different* principal mid-upload would be judged as the
//! first one. On this transport that is unobservable — `local_owner_role_resolver` answers `owner`
//! for every non-relay connection **without reading the identity at all**.
//!
//! On the relay path ([`RelayFsContext`]) it is unobservable for a stronger reason, and the day the
//! relay path is wired that reason is what carries the weight: the id a role check reads is the one
//! the **relay** stamped on the frame, and a `client.hello` cannot change it — `on_client_hello`
//! writes `Viewer { user_id: sender, name: hello.name }`, taking the stamped sender and discarding
//! whatever the hello claimed. So a mid-upload re-introduction can rename a principal and cannot
//! become one.
//!
//! # 3. `fs.*` over a relay binding
//!
//! [`RelayFsHost`] is the relay-side twin of [`crate::host::DaemonHost`]'s `fs` branch: it wraps a
//! `ForwarderHost` and answers the eight `fs.*` commands, `request.cancel`, and the inbound
//! `fs.writeFile.chunk` frames, passing everything else through. It lives here rather than in
//! `cadre-forwarder` for the reason [`FsContext`] lives here rather than in `cadre-transport`: a
//! relay uplink has no business knowing what a filesystem grant is, and the composition root is the
//! only party that knows both halves.
//!
//! What made this impossible until now is recorded in [`crate::host`]: `ForwarderHost::handle` lends
//! a `&Caller`, `FsManager::handle` takes an owned `Arc<dyn ReplyContext>`, and the bulk half of a
//! `Caller` was reachable only through the borrow — so a read had to be refused with
//! `no-binary-channel` before it began. `cadre_forwarder::Caller` is now `Clone`, and
//! [`RelayFsContext`] is the owned context that clone becomes.
//!
//! **Wired since `daemon.rs`'s `start_forwarders` grew its last layer**, which the note that used to
//! stand here said was one line away. It is the outermost wrapper of the chain built there:
//! `RelayFsHost(RelayProjectHost(SharedMachineHost(ManagerHost)))`. See [`crate::projects`] for the
//! layer underneath, which exists against the same defect one subsystem along.

use std::collections::HashMap;
use std::sync::Arc;

use cadre_daemon::SessionManager;
use cadre_daemon_support::projects::root_guard::RootGuard;
use cadre_daemon_support::projects::ProjectManager;
use cadre_forwarder::host::{BoxFuture, ForwarderHost};
use cadre_forwarder::Caller;
use cadre_fs::{local_owner_role_resolver, FsAuthorizer, FsManager, FsRootSources, RootSource};
use cadre_protocol::generated::{BinaryFrameHeader, DaemonEvent};
use cadre_transport::{BinaryFrameMessage, ReplyContext};

/// Build the daemon's `fs.*` handler with the policy above.
#[must_use]
pub fn create_fs_manager(
    projects: &Arc<ProjectManager>,
    manager: &SessionManager,
    state_dir: &std::path::Path,
) -> FsManager {
    FsManager::builder()
        .authorizer(create_fs_authorizer(projects, manager, state_dir))
        .build()
}

/// The authorizer alone: the roots, and the role resolver over them.
///
/// Split out of [`create_fs_manager`] so the Asset Studio shares **this object** rather than an
/// equivalent one — see `crate::asset_studio::authz`, whose contract is "the same grants `fs.*`
/// uses, with the session table in front".
#[must_use]
pub fn create_fs_authorizer(
    projects: &Arc<ProjectManager>,
    manager: &SessionManager,
    // The daemon's own state directory - **excluded** from the out-of-root read exception below.
    state_dir: &std::path::Path,
) -> Arc<FsAuthorizer> {
    let roots = {
        let for_projects = Arc::clone(projects);
        let for_worktrees = Arc::clone(projects);
        let for_sessions = manager.clone();
        FsRootSources::new()
            .projects(move || {
                for_projects
                    .list_projects()
                    .into_iter()
                    .map(|p| RootSource {
                        id: p.project_id,
                        path: p.path,
                        name: Some(p.name),
                    })
                    .collect()
            })
            .worktrees(move || {
                for_worktrees
                    .known_worktrees()
                    .into_iter()
                    // The ref is the display label a client shows for a worktree, which is what the
                    // TypeScript passes as `ref` in the same slot.
                    .map(|w| RootSource {
                        id: w.worktree_id,
                        path: w.path,
                        name: Some(w.r#ref),
                    })
                    .collect()
            })
            .sessions({
                // Reuse the home `RootGuard` (only rebuilt if `home_dir` changes), and snapshot
                // lightweight `(session_id, cwd, name)` candidates instead of materialising the
                // full `SessionSummary` list. Per-cwd write-root checks are re-evaluated freshly on
                // every call (deduplicated per distinct cwd within that call) so a retargeted
                // symlink/junction can never stay cached as an allowed write root.
                let guard_cache =
                    std::sync::Mutex::new((std::path::PathBuf::new(), None::<RootGuard>));
                move || {
                    let home = cadre_daemon_support::home::home_dir();
                    let candidates = for_sessions.session_write_root_candidates();
                    let guard = {
                        let mut cached = guard_cache.lock().expect("fs RootGuard cache");
                        if cached.0 != home || cached.1.is_none() {
                            cached.0 = home.clone();
                            cached.1 = Some(RootGuard::new(&home));
                        }
                        cached.1.clone().expect("RootGuard populated")
                    };
                    session_write_roots(candidates, |cwd| {
                        cadre_daemon::fs_write_root_refusal_with(cwd, &guard).is_none()
                    })
                }
            })
            .build()
    };
    let role_for = {
        let manager = manager.clone();
        local_owner_role_resolver(move |user_id| manager.machine_role_for(user_id))
    };
    /*
        **The one place the out-of-root exception is switched on**, and it is stated here rather
        than defaulted in `cadre-fs` so that the decision belongs to the daemon that ships it.

        The GUI opens a file by clicking its path in a conversation, and agents name files outside
        the project constantly - a scratch file under the temp directory, a config in the home
        directory, a checkout nobody registered. Every one of those was refused, and the refusal
        reached the reader as a link that did not work.

        `cadre_fs::unscoped_read` is where the bounds are: `owner` only, reads only, and every other
        embedding keeps deny-by-default. Read it before changing this line - it is also where the
        cost is written down, which is that path containment stops being enforced for an owner's
        read. A real grant model is the follow-up; see the spec's §6.

        **The daemon's own state directory is held back**, and it is the one exclusion worth making
        by hand. `~/.cadre` is not a user's file that an agent might mention - it is where this
        daemon keeps `state.json`, its machine auth key and its provider credentials, so a webview
        that could read it could read the machine's identity out of it. Everything else the
        exception reaches is a file the owner could open in any editor; this is not.
    */
    /*
        **The state directory is off limits to every caller, whatever the grants say.**

        `~/.cadre` holds `user.json` (the user's signing key, in the clear), the account and binding
        records, and any provider token. None of it is a file a conversation would name, and all of
        it was reachable: grants come from projects, worktrees and **session working directories**,
        and nothing validates those paths - so a session spawned with `cwd` here, or this directory
        added as a project, made the whole of it readable *and writable* over `fs.*`, relay
        included. `with_protected_roots` is checked before the grants for exactly that reason.

        Worktrees are carved back out. They live *inside* the state directory by default
        (`~/.cadre/worktrees`), and a checkout is precisely what a session is meant to read and
        write - protecting the parent without this would make every sidecar worktree unopenable.

        **This governs `fs.*`, which is the UI's route to the disk. It is not a sandbox around the
        agent**, which runs as this same OS user and reads files with its own tools without ever
        entering this crate. See the threat model in `cadre_fs`'s module header.
    */
    let protected = cadre_fs::FsProtectedRoot::new(state_dir.to_string_lossy().into_owned())
        .except(state_dir.join("worktrees").to_string_lossy().into_owned());
    let for_evidence = manager.clone();
    let evidence_grants: cadre_fs::FsFileGrantsSource = Arc::new(move || {
        for_evidence
            .evidence_file_paths()
            .into_iter()
            .map(cadre_fs::FsFileGrant::read_only)
            .collect()
    });
    // #996 §3: `with_unscoped_owner_reads(true)` is replaced by daemon-harvested evidence-based
    // per-file grants (owner-only, read-only, exact `realpath` + open-handle device/inode
    // containment) beneath the protected state-directory floor.
    Arc::new(
        FsAuthorizer::new(roots, role_for)
            .with_protected_roots(vec![protected])
            .with_home_dir(
                cadre_daemon_support::home::home_dir()
                    .to_string_lossy()
                    .into_owned(),
            )
            .with_file_grants(evidence_grants),
    )
}

/// The sessions `(id, cwd, name)` whose cwd `writable` accepts, as write roots - asking `writable`
/// **once per distinct cwd**.
///
/// This runs on every `fs.*` request, on the async workers every other reply waits for, and each
/// verdict costs a `canonicalize`. Asking per session made one `fs.stat` cost half a second on a
/// machine with 1,551 sessions, and a conversation whose file links each send one waited ten
/// seconds behind them. Those sessions have 442 distinct cwds, so judging each once is the same
/// answer for a fraction of the calls. The key is the cwd as spelled: two spellings of one folder
/// are judged twice, which costs a call and changes no verdict.
fn session_write_roots(
    sessions: impl IntoIterator<Item = (String, String, String)>,
    mut writable: impl FnMut(&str) -> bool,
) -> Vec<RootSource> {
    let mut verdicts: HashMap<String, bool> = HashMap::new();
    sessions
        .into_iter()
        .filter(|(_, cwd, _)| match verdicts.get(cwd) {
            Some(verdict) => *verdict,
            None => {
                let verdict = writable(cwd);
                verdicts.insert(cwd.clone(), verdict);
                verdict
            }
        })
        .map(|(id, path, name)| RootSource {
            id,
            path,
            name: Some(name),
        })
        .collect()
}

/// A transport connection, as `cadre-fs` needs to see it.
///
/// Built per command: see the module header for what the identity snapshot costs and where.
pub struct FsContext {
    connection_id: String,
    identity: Option<cadre_fs::CallerIdentity>,
    ctx: Arc<ReplyContext>,
}

impl std::fmt::Debug for FsContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FsContext")
            .field("connection_id", &self.connection_id)
            .field("identity", &self.identity)
            .finish_non_exhaustive()
    }
}

impl FsContext {
    /// Snapshot one connection for one command.
    #[must_use]
    pub fn of(ctx: &Arc<ReplyContext>) -> Arc<dyn cadre_fs::ReplyContext> {
        Arc::new(Self {
            connection_id: ctx.connection_id().to_string(),
            // Two `CallerIdentity` types with the same two fields, for the same reason there are two
            // `AgentAdapter`s: neither crate depends on the other. Mechanical *because* they agree;
            // if they stop agreeing, this is where it fails to compile.
            identity: ctx.identity().map(|id| cadre_fs::CallerIdentity {
                user_id: id.user_id,
                name: id.name,
            }),
            ctx: Arc::clone(ctx),
        })
    }
}

impl cadre_fs::ReplyContext for FsContext {
    fn connection_id(&self) -> &str {
        &self.connection_id
    }

    fn identity(&self) -> Option<&cadre_fs::CallerIdentity> {
        self.identity.as_ref()
    }

    fn reply(&self, event: DaemonEvent) {
        self.ctx.reply(&event);
    }

    fn supports_binary(&self) -> bool {
        self.ctx.supports_binary()
    }

    fn reply_binary(&self, header: BinaryFrameHeader, payload: &[u8]) {
        self.ctx.reply_binary(&header, payload);
    }

    /// The socket's outbox, which is what `fs.readFile` paces itself against (#995). Without it a
    /// read queues its whole file at once and the outbox budget has to be sized for that.
    fn buffered_bytes(&self) -> Option<u64> {
        self.ctx.buffered_bytes()
    }
}

/// A **relay** caller, as `cadre-fs` needs to see it.
///
/// The owned half of the seam described in this module's header §3. A [`Caller`] is lent to
/// `ForwarderHost::handle` for one dispatch; this holds a clone of it, which is what lets an
/// `fs.writeFile` started now be answered when its bytes finish arriving — and, more basically, what
/// lets a read happen at all, since `FsManager::handle` takes ownership.
pub struct RelayFsContext {
    connection_id: String,
    identity: Option<cadre_fs::CallerIdentity>,
    caller: Caller,
}

impl std::fmt::Debug for RelayFsContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayFsContext")
            .field("connection_id", &self.connection_id)
            .field("identity", &self.identity)
            .finish_non_exhaustive()
    }
}

impl RelayFsContext {
    /// Snapshot one relay caller. Cheap: two `String`s and two `Arc` bumps.
    #[must_use]
    pub fn of(caller: &Caller) -> Arc<dyn cadre_fs::ReplyContext> {
        Arc::new(Self {
            connection_id: caller.connection_id().to_string(),
            identity: caller.identity().map(|id| cadre_fs::CallerIdentity {
                user_id: id.user_id.clone(),
                name: id.name.clone(),
            }),
            caller: caller.clone(),
        })
    }
}

impl cadre_fs::ReplyContext for RelayFsContext {
    fn connection_id(&self) -> &str {
        &self.connection_id
    }

    fn identity(&self) -> Option<&cadre_fs::CallerIdentity> {
        self.identity.as_ref()
    }

    fn reply(&self, event: DaemonEvent) {
        self.caller.reply(event);
    }

    /// **True**, and this one line is the whole of the `fs.readFile` fix.
    ///
    /// `FsManager::read_file` refuses with `no-binary-channel` before it opens the file when this is
    /// false, so a relay context that could not reach the bulk replier would have had to answer
    /// `false` and refuse every read on the machine. The relay socket carries binary as a
    /// base64 `binary.frame` envelope inside the sealed frame (`cadre_transport::to_binary_envelope`),
    /// which is §7.13's reliability floor and byte-exact — slower than the direct path's raw frame,
    /// never absent.
    fn supports_binary(&self) -> bool {
        true
    }

    fn reply_binary(&self, header: BinaryFrameHeader, payload: &[u8]) {
        self.caller.reply_binary(&header, payload);
    }
}

/// `fs.*` over a relay binding: a [`ForwarderHost`] decorator.
///
/// The relay-side twin of [`crate::host::DaemonHost`]'s filesystem branch, and deliberately the same
/// three routes in the same order — the eight `fs.*` commands, `request.cancel`, and the inbound
/// bulk frames — so the two surfaces cannot answer a command locally and drop it remotely.
///
/// A decorator rather than a field on `ManagerHost`, because what a daemon hands its forwarder is
/// already a composition (`daemon.rs` wraps `ManagerHost` to add terminal revocation), and a second
/// optional subsystem inside `cadre-forwarder` would put the filesystem policy in the crate that
/// should know least about it.
pub struct RelayFsHost {
    inner: Arc<dyn ForwarderHost>,
    fs: FsManager,
}

impl std::fmt::Debug for RelayFsHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayFsHost").finish_non_exhaustive()
    }
}

impl RelayFsHost {
    /// Wrap a host so its binding also answers `fs.*`.
    #[must_use]
    pub fn new(inner: Arc<dyn ForwarderHost>, fs: FsManager) -> Self {
        Self { inner, fs }
    }
}

impl ForwarderHost for RelayFsHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn owns_session(&self, session_id: &str) -> bool {
        self.inner.owns_session(session_id)
    }

    /// Passed through. `fs.*` has no broadcast of its own — every filesystem answer goes back down
    /// the requesting caller's channel — so the daemon's stream is the wrapped host's, whole.
    ///
    /// Forwarding rather than answering `Subscription::noop()` is the difference between issue #177
    /// being fixed and being moved one layer out: this wrapper is what `cadred` actually hands the
    /// uplink, so a `noop` here silences the session manager just as completely as never
    /// subscribing did.
    fn subscribe_events(
        &self,
        handler: cadre_transport::host::EventHandler,
    ) -> cadre_transport::host::Subscription {
        self.inner.subscribe_events(handler)
    }

    fn handle<'a>(
        &'a self,
        command: cadre_protocol::generated::ClientCommand,
        caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let cadre_protocol::generated::ClientCommand::RequestCancel(cancel) = &command {
                // Registry-wide rather than filesystem-specific, and routed here for the same reason
                // `DaemonHost` routes it: `FsManager` owns the only `RequestRegistry` in the daemon,
                // and `SessionManager` does not answer `request.cancel` at all — so passing it
                // through would drop it.
                self.fs.cancel(cancel, RelayFsContext::of(caller).as_ref());
                return;
            }
            // `fs.openNative` opens a window on *this* machine's screen, which a relay caller is
            // not sitting at — whatever role it holds. Answered here, refused, rather than passed
            // inward to a session manager that would drop it and leave the caller waiting out its
            // deadline. `local: false` is what makes `native_open` refuse it.
            if let cadre_protocol::generated::ClientCommand::FsOpenNativeCmd(cmd) = &command {
                crate::native_open::answer(
                    cmd,
                    RelayFsContext::of(caller).as_ref(),
                    false,
                    self.fs.authorizer().map(AsRef::as_ref),
                    &crate::native_open::SystemLauncher,
                )
                .await;
                return;
            }
            match cadre_fs::FsCommand::from_client(command) {
                Ok(fs_command) => self.fs.handle(fs_command, RelayFsContext::of(caller)).await,
                // Awaited, not spawned: `ForwarderHost::handle` is async precisely so a connection's
                // commands stay in arrival order (see that trait's docs), and spawning here would
                // reintroduce the local socket's interleaving on the one path that does not have it.
                Err(command) => self.inner.handle(command, caller).await,
            }
        })
    }

    /// Always, because this host has a bulk path whatever the inner one has.
    ///
    /// Read by the forwarder *before* a frame is reassembled — a host that answers `false` has its
    /// chunk groups dropped rather than buffered — so this must not be `inner.handles_binary()`,
    /// which is `false` for the session-manager host and would silently discard every
    /// `fs.writeFile` payload.
    ///
    /// # What that costs, since it turns a guard off
    ///
    /// An independent review raised this as a memory-exhaustion hazard: with `false`, a relay
    /// sender's chunks are refused before anything is allocated; with `true`, chunks of **any**
    /// declared type are buffered by `RelayForwarder`'s reassembler, and this host only discovers a
    /// frame is nobody's after the group has been assembled. Two facts bound it, and neither is
    /// this file's to add:
    ///
    /// - reassembly is capped independently, per sender, by
    ///   `cadre_webrtc::chunking::ChunkReassemblerLimits::default()` — 16 MiB across all groups,
    ///   16 groups, 8 MiB per message, and a 60 s idle TTL — so the exposure is 16 MiB per relay
    ///   principal, not unbounded, and the reassembler copies out of the receive buffer rather than
    ///   slicing it;
    /// - `handles_binary` takes no argument, so there is no type-aware admission to offer instead.
    ///
    /// And the exposure is not one this decorator introduces so much as one `fs.writeFile` *is*: a
    /// daemon that accepts uploads over a relay must buffer a stranger's chunks by definition. The
    /// filesystem's own second bound — sixteen transfers per connection, 64 MiB each — applies once
    /// a frame arrives here.
    fn handles_binary(&self) -> bool {
        true
    }

    fn handle_binary<'a>(
        &'a self,
        frame: BinaryFrameMessage,
        caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if frame.header.r#type == cadre_fs::FS_WRITE_CHUNK {
                // A move: `BinaryFrameMessage::payload` and `cadre_fs::BinaryFrame::payload` are the
                // same `Bytes`, so a 10 MiB upload changes struct and not address.
                let frame = cadre_fs::BinaryFrame {
                    header: frame.header,
                    payload: frame.payload,
                };
                self.fs
                    .handle_binary(&frame, RelayFsContext::of(caller))
                    .await;
                return;
            }
            // Not ours. Asked rather than assumed: this host answers `handles_binary` for the whole
            // composition, so refusing to consult the inner one here would turn its own "I have no
            // bulk path" into "my bulk frames are silently eaten by the filesystem".
            if self.inner.handles_binary() {
                self.inner.handle_binary(frame, caller).await;
            }
        })
    }

    fn list_local_presence(&self) -> Vec<cadre_protocol::generated::Presence> {
        self.inner.list_local_presence()
    }

    fn advertisement(&self) -> cadre_daemon::registry::AdapterAdvertisement {
        self.inner.advertisement()
    }

    fn emit_external_presence(&self, presence: cadre_protocol::generated::Presence) {
        self.inner.emit_external_presence(presence);
    }

    fn set_default_role(&self, user_id: &str, role: cadre_protocol::generated::ShareRole) {
        self.inner.set_default_role(user_id, role);
    }

    fn set_machine_owner(&self, user_id: &str) {
        self.inner.set_machine_owner(user_id);
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.inner.revoke_default_role(user_id);
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.inner.release_relay_viewer(connection_id, session_id);
    }

    fn handle_session_fork(&self, event: cadre_protocol::generated::SessionForkEvent) {
        self.inner.handle_session_fork(event);
    }

    fn handle_session_rotate_key(&self, event: cadre_protocol::generated::SessionRotateKeyEvent) {
        self.inner.handle_session_rotate_key(event);
    }

    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        self.inner.refresh_archive_relay_wraps(rotate);
    }

    fn rotate_archive_session_key(&self, session_id: &str) {
        self.inner.rotate_archive_session_key(session_id);
    }

    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        self.inner.seed_mentions(session_id, pending);
    }

    fn default_machine_name(&self) -> Option<String> {
        self.inner.default_machine_name()
    }

    fn handle_signal(&self, signal: cadre_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::Role;
    use std::sync::Mutex;

    /// The judgement is a `canonicalize` run on every `fs.*` request, so sessions sharing a cwd
    /// must share one verdict - and a refused cwd must still drop every session in it.
    #[test]
    fn session_write_roots_judges_each_cwd_once() {
        let session = |id: &str, cwd: &str| (id.to_owned(), cwd.to_owned(), format!("name {id}"));
        let mut asked: Vec<String> = Vec::new();
        let roots = session_write_roots(
            [
                session("s1", "/work/app"),
                session("s2", "/"),
                session("s3", "/work/app"),
                session("s4", "/work/lib"),
                session("s5", "/"),
                session("s6", "/work/app"),
            ],
            |cwd| {
                asked.push(cwd.to_owned());
                cwd != "/"
            },
        );
        assert_eq!(asked, ["/work/app", "/", "/work/lib"]);
        let kept: Vec<(&str, &str)> = roots
            .iter()
            .map(|r| (r.id.as_str(), r.path.as_str()))
            .collect();
        assert_eq!(
            kept,
            [
                ("s1", "/work/app"),
                ("s3", "/work/app"),
                ("s4", "/work/lib"),
                ("s6", "/work/app"),
            ]
        );
        assert_eq!(roots[0].name.as_deref(), Some("name s1"));
    }

    fn manager() -> SessionManager {
        SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )))
    }

    fn projects(state_dir: &std::path::Path) -> Arc<ProjectManager> {
        Arc::new(ProjectManager::new(
            cadre_daemon_support::projects::ProjectManagerDeps {
                vcs: Arc::new(cadre_vcs::VcsRegistry::new()),
                store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                    state_dir.join("state.json"),
                )),
                worktree_root: Some(state_dir.join("worktrees")),
                new_id: cadre_daemon_support::projects::uuid_ids(),
                create_watcher: cadre_daemon_support::projects::default_create_watcher(),
                shell_cwds: Arc::new(Vec::new),
            },
        ))
    }

    #[derive(Default)]
    struct Collector {
        events: Mutex<Vec<DaemonEvent>>,
    }

    impl cadre_transport::ReplyChannel for Collector {
        fn reply(&self, event: &DaemonEvent) {
            self.events.lock().unwrap().push(event.clone());
        }
    }

    fn context(connection_id: &str) -> (Arc<ReplyContext>, Arc<Collector>) {
        let channel = Arc::new(Collector::default());
        let ctx = Arc::new(ReplyContext::new(
            connection_id.to_string(),
            true,
            Arc::clone(&channel) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        (ctx, channel)
    }

    /// `fs.readFile` paces itself on `buffered_bytes` (#995). The trait's default is `None` — "no
    /// signal", which streams unpaced — so a loopback context that forgot to forward the socket's
    /// count would compile, pass every read test, and quietly put the whole-file burst back.
    #[test]
    fn the_loopback_context_reports_the_sockets_outbox_to_the_filesystem() {
        struct Depth;
        impl cadre_transport::ReplyChannel for Depth {
            fn reply(&self, _: &DaemonEvent) {}
            fn buffered_bytes(&self) -> Option<u64> {
                Some(12_345)
            }
        }
        let ctx = Arc::new(ReplyContext::new("c1".into(), true, Arc::new(Depth)));
        assert_eq!(FsContext::of(&ctx).buffered_bytes(), Some(12_345));
    }

    /// **The failure this module exists to prevent.** An `FsManager` with no authorizer refuses
    /// every root-scoped operation to everybody, so a policy that is not wired here is not a missing
    /// feature — it is a filesystem surface that lists directories and can open nothing.
    #[tokio::test]
    async fn a_session_cwd_is_a_grant_and_a_path_outside_every_root_is_refused() {
        let dir = tempdir("roots");
        std::fs::write(dir.join("inside.txt"), b"hello").expect("write");
        let outside =
            std::env::temp_dir().join(format!("cadred-fs-outside-{}", std::process::id()));
        std::fs::create_dir_all(&outside).expect("outside");
        std::fs::write(outside.join("secret.txt"), b"nope").expect("write");

        let manager = manager();
        let fs = {
            // Only the session source is populated: the grant under test is the session cwd, and a
            // project grant would make the assertion pass for the wrong reason.
            let cwd = dir.to_string_lossy().into_owned();
            let roots = FsRootSources::new()
                .sessions(move || vec![RootSource::new("s1", cwd.clone())])
                .build();
            let manager = manager.clone();
            FsManager::builder()
                .authorizer(Arc::new(FsAuthorizer::new(
                    roots,
                    local_owner_role_resolver(move |u| manager.machine_role_for(u)),
                )))
                .build()
        };

        let (ctx, seen) = context("c1");
        fs.handle(
            cadre_fs::FsCommand::Stat(cadre_protocol::generated::FsStatCmd {
                r#type: cadre_protocol::generated::FsStatCmd::TYPE.to_string(),
                request_id: "r1".into(),
                machine_id: "m1".into(),
                path: dir.join("inside.txt").to_string_lossy().into_owned(),
            }),
            FsContext::of(&ctx),
        )
        .await;
        fs.handle(
            cadre_fs::FsCommand::Stat(cadre_protocol::generated::FsStatCmd {
                r#type: cadre_protocol::generated::FsStatCmd::TYPE.to_string(),
                request_id: "r2".into(),
                machine_id: "m1".into(),
                path: outside.join("secret.txt").to_string_lossy().into_owned(),
            }),
            FsContext::of(&ctx),
        )
        .await;

        let events = seen.events.lock().unwrap();
        let results: Vec<&cadre_protocol::generated::FsStatResult> = events
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::FsStatResult(r) => Some(r),
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 2, "{events:?}");
        assert!(
            results[0].error.is_none(),
            "a file under a granted root must stat: {:?}",
            results[0]
        );
        assert_eq!(results[0].stat.as_ref().map(|s| s.size), Some(5.0));
        assert!(
            results[1].error.is_some(),
            "a file outside every root must be refused"
        );
    }

    /// **Issue #877, through the daemon's own wiring.** A conversation discovered on disk puts its
    /// working directory on the session roster; that directory is outside every project, and a
    /// relay observer must not be able to open anything under it. The machine's own user still can.
    #[tokio::test]
    async fn a_relay_observer_cannot_read_under_a_discovered_sessions_cwd() {
        let state_dir = tempdir("discovered-state");
        let discovered = tempdir("discovered-cwd");
        std::fs::write(discovered.join("notes.txt"), b"private").expect("write");

        let manager = manager();
        manager.set_default_role("u-obs", Role::Observer);
        manager.register_deferred_mirror(
            "mirror-1",
            "m1",
            cadre_protocol::generated::Vendor::Claude,
            &discovered.to_string_lossy(),
            Arc::new(|_offset| {
                Box::pin(async { Err(cadre_daemon::adapter::AgentError::new("not started")) })
            }),
            None,
            None,
            None,
            None,
            None,
            cadre_protocol::generated::SessionStatus::Ended,
        );
        assert!(
            manager
                .list_session_summaries()
                .iter()
                .any(|s| s.cwd == discovered.to_string_lossy()),
            "precondition: the discovered cwd is on the roster"
        );
        let fs = create_fs_manager(&projects(&state_dir), &manager, &state_dir);
        let stat = |request_id: &str| {
            cadre_fs::FsCommand::Stat(cadre_protocol::generated::FsStatCmd {
                r#type: cadre_protocol::generated::FsStatCmd::TYPE.to_string(),
                request_id: request_id.into(),
                machine_id: "m1".into(),
                path: discovered.join("notes.txt").to_string_lossy().into_owned(),
            })
        };

        let (observer, seen_by_observer) = context("relay:m1:u-obs");
        observer.set_identity(cadre_transport::CallerIdentity {
            user_id: "u-obs".into(),
            name: "Obs".into(),
        });
        fs.handle(stat("r1"), FsContext::of(&observer)).await;
        let (local, seen_locally) = context("c-local");
        fs.handle(stat("r2"), FsContext::of(&local)).await;

        let result = |seen: &Collector| {
            seen.events
                .lock()
                .unwrap()
                .iter()
                .find_map(|e| match e {
                    DaemonEvent::FsStatResult(r) => Some(r.clone()),
                    _ => None,
                })
                .expect("an fs.stat result")
        };
        let observed = result(&seen_by_observer);
        assert!(
            observed.error.is_some() && observed.stat.is_none(),
            "a relay observer read under a discovered cwd: {observed:?}"
        );
        let owned = result(&seen_locally);
        assert!(
            owned.error.is_none(),
            "the machine's own user keeps the session root: {owned:?}"
        );
    }

    /// #893: a session whose cwd is over-broad (here the file-system root, which is one whatever the
    /// home directory is) is left out of the grant list, even for the machine's own user, while an
    /// ordinary session cwd beside it is still a write root.
    #[tokio::test]
    async fn an_over_broad_session_cwd_is_not_a_root() {
        let state_dir = tempdir("broad-state");
        let ordinary = tempdir("broad-ordinary");
        let manager = manager();
        // The root of the temp directory's file system: `/`, or `C:\` on Windows, where `/` is not
        // an absolute path and would be refused by the authorizer whatever this change did.
        let fs_root = std::env::temp_dir()
            .ancestors()
            .last()
            .expect("a root")
            .to_string_lossy()
            .into_owned();
        for (id, cwd) in [
            ("mirror-root", fs_root),
            ("mirror-ok", ordinary.to_string_lossy().into_owned()),
        ] {
            manager.register_deferred_mirror(
                id,
                "m1",
                cadre_protocol::generated::Vendor::Claude,
                &cwd,
                Arc::new(|_offset| {
                    Box::pin(async { Err(cadre_daemon::adapter::AgentError::new("not started")) })
                }),
                None,
                None,
                None,
                None,
                None,
                cadre_protocol::generated::SessionStatus::Ended,
            );
        }
        // Straight to the authorizer: the owner's `fs.roots` is the unscoped listing, so the grant
        // list is only observable as what a write is allowed under.
        let authz = create_fs_authorizer(&projects(&state_dir), &manager, &state_dir);
        let (local, _) = context("c-local");
        let requester = cadre_fs::requester_of(FsContext::of(&local).as_ref());
        let elsewhere = tempdir("broad-elsewhere").join("new.txt");
        assert!(
            !matches!(
                authz
                    .authorize(
                        &requester,
                        &elsewhere.to_string_lossy(),
                        cadre_fs::FsAccess::Write
                    )
                    .await,
                cadre_fs::FsDecision::Allowed { .. }
            ),
            "a session at / made {} writable",
            elsewhere.display()
        );
        assert!(matches!(
            authz
                .authorize(
                    &requester,
                    &ordinary.join("new.txt").to_string_lossy(),
                    cadre_fs::FsAccess::Write
                )
                .await,
            cadre_fs::FsDecision::Allowed { .. }
        ));
    }

    /// The grant list [`create_fs_manager`] builds is the *daemon's own* project list.
    ///
    /// Driven through `fs.roots` and `fs.stat` rather than by reading the closure back, because the
    /// defect this guards against is a manager built with no authorizer or with an empty source —
    /// both of which are invisible until a file will not open.
    #[tokio::test]
    async fn a_registered_project_is_a_grant_and_nothing_else_is() {
        let state_dir = tempdir("derived");
        let project_dir = tempdir("derived-project");
        std::fs::write(project_dir.join("README.md"), b"# hi").expect("write");
        // Written straight into `state.json`: `project.add` would run the VCS registry, and what is
        // under test is the grant source, not `git`.
        std::fs::write(
            state_dir.join("state.json"),
            serde_json::to_vec(&serde_json::json!({
                "projects": [{
                    "projectId": "p1",
                    "machineId": "m1",
                    "name": "derived",
                    "path": project_dir.to_string_lossy(),
                    "health": "ok",
                    "vcs": {
                        "kind": "none",
                        "refKind": "branch",
                        "capabilities": {
                            "aheadBehind": false, "branches": false, "fileStatus": false,
                            "isolation": "none", "merge": false, "needsConnection": false,
                            "stage": false
                        }
                    }
                }]
            }))
            .expect("json"),
        )
        .expect("state.json");

        let manager = manager();
        let projects = projects(&state_dir);
        // The registry hydrates on first command, not at construction, and `list_projects` is empty
        // until it does — which fails closed, so this has to happen before the grants can exist.
        projects
            .handle(
                cadre_daemon_support::projects::ProjectCommand::ProjectList,
                &cadre_daemon_support::projects::Reply {
                    projects: Box::new(|_| {}),
                    worktrees: Box::new(|_, _| {}),
                    error: Box::new(|_, _| {}),
                },
            )
            .await;
        assert_eq!(
            projects.list_projects().len(),
            1,
            "the fixture did not hydrate"
        );

        let fs = create_fs_manager(&projects, &manager, &state_dir);
        let (ctx, seen) = context("c1");
        for (request_id, path) in [
            ("r1", project_dir.join("README.md")),
            ("r2", state_dir.join("state.json")),
        ] {
            fs.handle(
                cadre_fs::FsCommand::Stat(cadre_protocol::generated::FsStatCmd {
                    r#type: cadre_protocol::generated::FsStatCmd::TYPE.to_string(),
                    request_id: request_id.into(),
                    machine_id: "m1".into(),
                    path: path.to_string_lossy().into_owned(),
                }),
                FsContext::of(&ctx),
            )
            .await;
        }
        let events = seen.events.lock().unwrap();
        let results: Vec<&cadre_protocol::generated::FsStatResult> = events
            .iter()
            .filter_map(|e| match e {
                DaemonEvent::FsStatResult(r) => Some(r),
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 2, "{events:?}");
        assert!(
            results[0].error.is_none(),
            "a file in a registered project must stat: {:?}",
            results[0]
        );
        assert!(
            results[1].error.is_some(),
            "the daemon's own state dir is not a grant and must be refused"
        );
        // **This assertion carries more weight than it used to.** The caller here is a loopback
        // connection, so it is `owner`, and `create_fs_authorizer` now lets an owner read outside
        // every root. The only thing still refusing this path is the state directory being passed
        // as `protected` — so if that exclusion is ever dropped, this is the test that says so.
    }

    /// A relay principal with no share has **no** role, and therefore no filesystem access — while
    /// the machine's own user, on a loopback connection, is `owner` without asserting anything.
    #[test]
    fn a_relay_connection_with_no_share_gets_no_role_and_a_local_one_gets_owner() {
        let manager = manager();
        let resolve = {
            let manager = manager.clone();
            local_owner_role_resolver(move |u| manager.machine_role_for(u))
        };
        let local = cadre_fs::FsRequester::local("c1");
        assert_eq!(resolve(&local), Some(Role::Owner));

        let stranger = cadre_fs::FsRequester {
            connection_id: "relay:m1:u9".into(),
            identity: Some(cadre_fs::CallerIdentity {
                user_id: "u9".into(),
                name: "Nine".into(),
            }),
        };
        assert_eq!(
            resolve(&stranger),
            None,
            "an unshared relay principal must have no role"
        );

        manager.set_default_role("u9", Role::Collaborator);
        assert_eq!(resolve(&stranger), Some(Role::Collaborator));
    }

    fn tempdir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-fs-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /* ---------------------------------------------------------------- *
     * RelayFsHost — `fs.*` over a binding
     * ---------------------------------------------------------------- */

    /// Everything one relay caller was sent, on both directions.
    #[derive(Default)]
    struct RelayWire {
        events: Mutex<Vec<DaemonEvent>>,
        frames: Mutex<Vec<(BinaryFrameHeader, Vec<u8>)>>,
    }

    impl RelayWire {
        /// A `Caller` addressed to this wire. `Caller::new` exists for exactly this: without it a
        /// composition root's relay routing could only be tested against a live relay.
        fn caller(self: &Arc<Self>, user_id: &str) -> Caller {
            let events = Arc::clone(self);
            let frames = Arc::clone(self);
            Caller::new(
                cadre_daemon::ReplyContext {
                    connection_id: format!("relay:m1:{user_id}"),
                    identity: Some(cadre_protocol::generated::Viewer {
                        user_id: user_id.to_string(),
                        name: user_id.to_string(),
                        avatar: None,
                    }),
                    binding_id: Some("b1".to_string()),
                    local: false,
                    reply: Arc::new(move |event| events.events.lock().unwrap().push(event)),
                },
                Arc::new(move |header: &BinaryFrameHeader, payload: &[u8]| {
                    frames
                        .frames
                        .lock()
                        .unwrap()
                        .push((header.clone(), payload.to_vec()));
                }),
            )
        }

        fn roots_result(&self) -> cadre_protocol::generated::FsRootsResult {
            self.events
                .lock()
                .unwrap()
                .iter()
                .find_map(|e| match e {
                    DaemonEvent::FsRootsResult(r) => Some(r.clone()),
                    _ => None,
                })
                .expect("an fs.roots.result")
        }

        fn list_result(&self) -> cadre_protocol::generated::FsListDirResult {
            self.events
                .lock()
                .unwrap()
                .iter()
                .find_map(|e| match e {
                    DaemonEvent::FsListDirResult(r) => Some(r.clone()),
                    _ => None,
                })
                .expect("an fs.listDir.result")
        }

        fn read_result(&self) -> cadre_protocol::generated::FsReadFileResult {
            self.events
                .lock()
                .unwrap()
                .iter()
                .find_map(|e| match e {
                    DaemonEvent::FsReadFileResult(r) => Some(r.clone()),
                    _ => None,
                })
                .expect("an fs.readFile.result")
        }

        fn payload(&self) -> Vec<u8> {
            self.frames
                .lock()
                .unwrap()
                .iter()
                .flat_map(|(_, body)| body.clone())
                .collect()
        }
    }

    /// The host `RelayFsHost` wraps: records what was passed through, answers nothing.
    #[derive(Default)]
    struct InnerHost {
        passed: Mutex<Vec<String>>,
        bulk: Mutex<Vec<String>>,
        binary: bool,
        /// How many times the wrapper passed a broadcast subscription through. See issue #177.
        subscribed: Mutex<usize>,
        /// Whatever `set_machine_owner` was told, so the wrapper's delegation is observable rather
        /// than inferred from behaviour three layers away.
        owner: Mutex<Option<String>>,
    }

    impl ForwarderHost for InnerHost {
        fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
            Vec::new()
        }

        /// Counted rather than ignored, so `RelayFsHost` forwarding the subscription is assertable.
        fn subscribe_events(
            &self,
            _handler: cadre_transport::host::EventHandler,
        ) -> cadre_transport::host::Subscription {
            *self.subscribed.lock().unwrap() += 1;
            cadre_transport::host::Subscription::noop()
        }

        fn handle<'a>(
            &'a self,
            command: cadre_protocol::generated::ClientCommand,
            _caller: &'a Caller,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.passed.lock().unwrap().push(
                    serde_json::to_value(&command)
                        .ok()
                        .and_then(|v| v["type"].as_str().map(str::to_string))
                        .unwrap_or_default(),
                );
            })
        }

        fn handles_binary(&self) -> bool {
            self.binary
        }

        fn handle_binary<'a>(
            &'a self,
            frame: BinaryFrameMessage,
            _caller: &'a Caller,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.bulk.lock().unwrap().push(frame.header.r#type.clone());
            })
        }

        fn set_machine_owner(&self, user_id: &str) {
            *self.owner.lock().unwrap() = Some(user_id.to_string());
        }
    }

    /// One granted directory and a manager scoped to a single relay collaborator.
    fn relay_fs(granted: &std::path::Path, user_id: &'static str) -> FsManager {
        let root = granted.to_string_lossy().into_owned();
        let roots = FsRootSources::new()
            .projects(move || vec![RootSource::new("p1", root.clone())])
            .build();
        FsManager::builder()
            // Four frames from a 200-byte file, so `seq`/`final` are exercised rather than assumed.
            .chunk_bytes(64)
            .authorizer(Arc::new(FsAuthorizer::new(
                roots,
                Arc::new(move |requester: &cadre_fs::FsRequester| {
                    (requester.identity.as_ref().map(|id| id.user_id.as_str()) == Some(user_id))
                        .then_some(Role::Collaborator)
                }),
            )))
            .build()
    }

    fn roots_cmd(request_id: &str) -> cadre_protocol::generated::ClientCommand {
        cadre_protocol::generated::ClientCommand::FsRootsCmd(
            cadre_protocol::generated::FsRootsCmd {
                r#type: cadre_protocol::generated::FsRootsCmd::TYPE.to_string(),
                request_id: request_id.to_string(),
                machine_id: "m1".to_string(),
            },
        )
    }

    fn list_dir_cmd(
        path: &std::path::Path,
        request_id: &str,
    ) -> cadre_protocol::generated::ClientCommand {
        cadre_protocol::generated::ClientCommand::FsListDirCmd(
            cadre_protocol::generated::FsListDirCmd {
                r#type: cadre_protocol::generated::FsListDirCmd::TYPE.to_string(),
                request_id: request_id.to_string(),
                machine_id: "m1".to_string(),
                path: path.to_string_lossy().into_owned(),
                stat: None,
            },
        )
    }

    fn read_cmd(
        path: &std::path::Path,
        request_id: &str,
    ) -> cadre_protocol::generated::ClientCommand {
        cadre_protocol::generated::ClientCommand::FsReadFileCmd(
            cadre_protocol::generated::FsReadFileCmd {
                r#type: cadre_protocol::generated::FsReadFileCmd::TYPE.to_string(),
                request_id: request_id.to_string(),
                machine_id: "m1".to_string(),
                path: path.to_string_lossy().into_owned(),
            },
        )
    }

    /// `fs.openNative` over a binding is **answered, refused**: a relay caller is not at this
    /// machine's screen, whatever its role. Not passed inward, where the session manager would drop
    /// it and leave the caller waiting out its deadline.
    #[tokio::test]
    async fn a_relay_caller_is_refused_fs_open_native_on_a_granted_file() {
        let dir = tempdir("relay-open-native");
        std::fs::write(dir.join("art.png"), b"x").expect("write");
        let host = RelayFsHost::new(
            Arc::new(InnerHost::default()) as Arc<dyn ForwarderHost>,
            relay_fs(&dir, "u-collab"),
        );
        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("u-collab");
        host.handle(
            cadre_protocol::generated::ClientCommand::FsOpenNativeCmd(
                cadre_protocol::generated::FsOpenNativeCmd {
                    action: cadre_protocol::generated::FsNativeAction::Open,
                    allow_executable: None,
                    machine_id: "m1".into(),
                    path: dir.join("art.png").to_string_lossy().into_owned(),
                    request_id: "r1".into(),
                    session_id: None,
                    r#type: cadre_protocol::generated::FsOpenNativeCmd::TYPE.into(),
                },
            ),
            &caller,
        )
        .await;
        let events = wire.events.lock().unwrap();
        let denied = events.iter().find_map(|e| match e {
            DaemonEvent::FsOpenNativeResult(r) => Some(
                r.error_detail
                    .as_ref()
                    .and_then(|e| e.denied.as_ref())
                    .map(ToString::to_string),
            ),
            _ => None,
        });
        assert_eq!(denied, Some(Some("not-local".to_string())));
    }

    /// **The `fs.readFile`-over-a-binding fix.** A relay caller's content comes back as binary
    /// frames on the caller's own bulk channel, and a path outside its grants is refused with no
    /// bytes on the wire.
    ///
    /// The mutation this was watched failing under is the state of the world before the fix:
    /// `RelayFsContext::supports_binary` returning `false`, which is what a reply context with no
    /// route to the bulk replier would have had to answer. The read then comes back
    /// `denied: "no-binary-channel"` and no frames are sent — a *successful-looking* reply, which is
    /// why the assertion is on the content and not merely on a result arriving.
    #[tokio::test]
    async fn a_relay_caller_reads_a_granted_file_and_is_refused_outside_it() {
        let dir = tempdir("relay-grant");
        let outside = tempdir("relay-outside");
        let content: Vec<u8> = (0..200u32).map(|i| ((i * 7) % 251) as u8).collect();
        std::fs::write(dir.join("read-me.bin"), &content).expect("write");
        std::fs::write(outside.join("secret.txt"), b"nope").expect("write");

        let host = RelayFsHost::new(
            Arc::new(InnerHost::default()) as Arc<dyn ForwarderHost>,
            relay_fs(&dir, "u-collab"),
        );
        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("u-collab");

        host.handle(read_cmd(&dir.join("read-me.bin"), "r1"), &caller)
            .await;
        let result = wire.read_result();
        assert!(
            result.error.is_none(),
            "a granted file must read over a binding: {result:?}"
        );
        assert_eq!(result.bytes, Some(200.0));
        assert_eq!(
            result.chunks,
            Some(4),
            "the content really was chunked, not summarised"
        );
        assert_eq!(
            wire.payload(),
            content,
            "the bytes reached the caller's bulk channel"
        );

        // The negative, on the same host: without it a manager that had lost its authorizer would
        // pass everything above.
        let denied_wire = Arc::new(RelayWire::default());
        let denied_caller = denied_wire.caller("u-collab");
        host.handle(read_cmd(&outside.join("secret.txt"), "r2"), &denied_caller)
            .await;
        let refusal = denied_wire.read_result();
        assert_eq!(
            refusal
                .error_detail
                .as_ref()
                .and_then(|e| e.denied.as_ref())
                .map(cadre_protocol::generated::FsDenialReason::as_str),
            Some("outside-roots")
        );
        assert!(
            denied_wire.frames.lock().unwrap().is_empty(),
            "a refused read must put no bytes on the wire at all"
        );

        // And a caller the share does not name gets nothing, on the same granted path.
        let stranger_wire = Arc::new(RelayWire::default());
        let stranger = stranger_wire.caller("u-stranger");
        host.handle(read_cmd(&dir.join("read-me.bin"), "r3"), &stranger)
            .await;
        assert_eq!(
            stranger_wire
                .read_result()
                .error_detail
                .and_then(|e| e.denied)
                .as_ref()
                .map(cadre_protocol::generated::FsDenialReason::as_str),
            Some("no-role"),
            "the relay-stamped identity is what the role check reads"
        );
    }

    /// The **production** role resolver, over a relay caller built the production way: no share
    /// means no access, and a share means exactly the role it granted.
    ///
    /// Separate from the test above, which supplies its own resolver and therefore keys only on the
    /// identity. This one uses `local_owner_role_resolver`, whose first decision is *not* about
    /// identity at all — it hands `owner` to any requester whose connection id does not start with
    /// `relay:`. So this is the test that fences [`RelayFsContext::connection_id`]: if it ever
    /// stopped carrying the forwarder's `relay:<machine>:<user>` spelling, every remote caller would
    /// be classified as this machine's own user and handed the whole filesystem, and every
    /// assertion in the test above would still pass.
    #[tokio::test]
    async fn a_relay_caller_is_never_mistaken_for_this_machines_own_user() {
        let dir = tempdir("relay-classify");
        std::fs::write(dir.join("f.txt"), b"hi").expect("write");
        let manager = manager();

        let root = dir.to_string_lossy().into_owned();
        let fs = {
            let roots = FsRootSources::new()
                .projects(move || vec![RootSource::new("p1", root.clone())])
                .build();
            let manager = manager.clone();
            FsManager::builder()
                .authorizer(Arc::new(FsAuthorizer::new(
                    roots,
                    local_owner_role_resolver(move |u| manager.machine_role_for(u)),
                )))
                .build()
        };
        let host = RelayFsHost::new(Arc::new(InnerHost::default()) as Arc<dyn ForwarderHost>, fs);

        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("u-remote");
        assert!(
            cadre_fs::is_relay_connection(RelayFsContext::of(&caller).connection_id()),
            "the context must present itself under the relay namespace"
        );

        host.handle(read_cmd(&dir.join("f.txt"), "r1"), &caller)
            .await;
        assert_eq!(
            wire.read_result()
                .error_detail
                .and_then(|e| e.denied)
                .as_ref()
                .map(cadre_protocol::generated::FsDenialReason::as_str),
            Some("no-role"),
            "an unshared relay principal must be refused a file inside a granted root"
        );

        // The same caller, once the machine has shared with them.
        manager.set_default_role("u-remote", Role::Collaborator);
        let shared = Arc::new(RelayWire::default());
        host.handle(
            read_cmd(&dir.join("f.txt"), "r2"),
            &shared.caller("u-remote"),
        )
        .await;
        assert!(
            shared.read_result().error.is_none(),
            "a shared relay principal reads inside the grant"
        );
        assert_eq!(shared.payload(), b"hi");
    }

    /// **This machine's owner, reaching it over the relay, holds their own filesystem.**
    ///
    /// The reported symptom was an empty Browse dialog on your own disk, and it came from two
    /// individually correct decisions composing into a third nobody made. `local_owner_role_resolver`
    /// hands `owner` to a *loopback* connection and to nobody else; and the relay deliberately never
    /// issues the owner a share, because a self-share would put a `Share` row on them and the lattice
    /// reads shares before ownership, so it would silently demote them on their own machine. Between
    /// them the owner arrived over the relay carrying no role at all -- and the desktop app takes the
    /// relay path even for a machine sitting on the same desk.
    ///
    /// Both halves are asserted on one host, because the "before" is a **successful-looking** reply:
    /// a result frame with no error, `scoped: true` and zero roots. A test that only checked the
    /// "after" would pass just as happily against a resolver that handed `owner` to every relay
    /// caller alive, which is the mistake with the larger blast radius.
    #[tokio::test]
    async fn the_machines_owner_browses_it_over_the_relay() {
        let granted = tempdir("relay-owner-granted");
        let elsewhere = tempdir("relay-owner-elsewhere");
        std::fs::write(elsewhere.join("mine.txt"), b"hi").expect("write");
        let manager = manager();

        let root = granted.to_string_lossy().into_owned();
        let fs = {
            let roots = FsRootSources::new()
                .projects(move || vec![RootSource::new("p1", root.clone())])
                .build();
            let manager = manager.clone();
            FsManager::builder()
                .authorizer(Arc::new(FsAuthorizer::new(
                    roots,
                    local_owner_role_resolver(move |u| manager.machine_role_for(u)),
                )))
                .build()
        };
        let host = RelayFsHost::new(Arc::new(InnerHost::default()) as Arc<dyn ForwarderHost>, fs);

        // Before: the machine has not been told who owns it, which is the state every daemon was in.
        let before = Arc::new(RelayWire::default());
        host.handle(roots_cmd("r1"), &before.caller("u-owner"))
            .await;
        let empty = before.roots_result();
        assert_eq!(empty.scoped, Some(true));
        assert!(
            empty.roots.is_empty(),
            "the picker had nothing to offer, and no error to explain it: {empty:?}"
        );

        // After: the relay's `GET /machines/:id/owner`, applied.
        manager.set_machine_owner("u-owner");

        let after = Arc::new(RelayWire::default());
        host.handle(roots_cmd("r2"), &after.caller("u-owner")).await;
        let listed = after.roots_result();
        assert_eq!(
            listed.scoped, None,
            "the owner browses the machine, not a set of grants"
        );
        assert!(
            !listed.roots.is_empty(),
            "the owner is offered the machine's roots"
        );
        assert!(
            !listed.home.is_empty(),
            "...and their own home, which a scoped caller is not told"
        );

        // And browsing really works, outside the one granted project: that directory is what the
        // picker exists to reach, since a path has to be reachable before it can become a checkout.
        let dir = Arc::new(RelayWire::default());
        host.handle(list_dir_cmd(&elsewhere, "r3"), &dir.caller("u-owner"))
            .await;
        let entries = dir.list_result();
        assert!(
            entries.error.is_none(),
            "the owner lists an ungranted directory: {entries:?}"
        );
        assert!(entries.entries.iter().any(|e| e.name == "mine.txt"));

        // A share cannot demote the owner of the machine it is on. The relay declines to mint one
        // for exactly this reason; asserting it here means the guarantee survives a relay that stops
        // agreeing, and a revocation that arrives carrying the wrong user id.
        manager.set_default_role("u-owner", Role::Observer);
        manager.revoke_default_role("u-owner");
        let still = Arc::new(RelayWire::default());
        host.handle(list_dir_cmd(&elsewhere, "r4"), &still.caller("u-owner"))
            .await;
        assert!(
            still.list_result().error.is_none(),
            "ownership outranks the share map, including an explicit revocation"
        );

        // The negative, on the same host: all of the above must still fail for everybody else.
        let stranger = Arc::new(RelayWire::default());
        host.handle(list_dir_cmd(&elsewhere, "r5"), &stranger.caller("u-other"))
            .await;
        assert_eq!(
            stranger
                .list_result()
                .error_detail
                .and_then(|e| e.denied)
                .as_ref()
                .map(cadre_protocol::generated::FsDenialReason::as_str),
            Some("no-role"),
            "naming an owner must widen nothing for anybody else"
        );
    }

    /// `RelayFsHost` passes `set_machine_owner` down.
    ///
    /// Worth its own test because the trait method has a **default no-op body** -- needed so hosts
    /// with no manager behind them are unaffected -- and this crate stacks two decorators in front of
    /// `ManagerHost` (`RelayFsHost` over `SharedMachineHost`). A hop that inherits the no-op instead
    /// of forwarding compiles, says nothing, and reproduces the empty Browse dialog exactly.
    #[tokio::test]
    async fn the_machine_owner_is_passed_down_to_the_inner_host() {
        let dir = tempdir("relay-owner-delegation");
        let inner = Arc::new(InnerHost::default());
        let host = RelayFsHost::new(
            Arc::clone(&inner) as Arc<dyn ForwarderHost>,
            relay_fs(&dir, "u"),
        );

        host.set_machine_owner("u-owner");

        assert_eq!(inner.owner.lock().unwrap().as_deref(), Some("u-owner"));
    }

    /// A command this host does not own is handed to the inner one **unmoved**.
    ///
    /// This is `FsCommand::from_client`'s `Result` at the composition root: the `Err` arm carries the
    /// command back, so routing costs a `match` and not a clone of every message. A router that
    /// dropped it here would leave every session command on a shared machine unanswered.
    #[tokio::test]
    async fn a_non_fs_command_is_passed_through_and_request_cancel_is_not() {
        let dir = tempdir("relay-passthrough");
        let inner = Arc::new(InnerHost::default());
        let host = RelayFsHost::new(
            Arc::clone(&inner) as Arc<dyn ForwarderHost>,
            relay_fs(&dir, "u"),
        );
        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("u");

        host.handle(
            cadre_protocol::generated::ClientCommand::SessionList(
                cadre_protocol::generated::SessionList {
                    r#type: cadre_protocol::generated::SessionList::TYPE.to_string(),
                },
            ),
            &caller,
        )
        .await;
        assert_eq!(
            *inner.passed.lock().unwrap(),
            vec!["session.list".to_string()]
        );

        // The daemon's **broadcast** goes through too, and it is asserted here rather than assumed
        // from `handle` above because the two travel different paths: a command is a request with an
        // answer, and a broadcast has no requester at all. Issue #177 is what happens when only the
        // first one is wired — every request is answered and nothing is ever announced.
        drop(host.subscribe_events(Arc::new(|_| {})));
        assert_eq!(
            *inner.subscribed.lock().unwrap(),
            1,
            "RelayFsHost must pass the daemon's broadcast subscription down, not swallow it"
        );

        // `request.cancel` is the exception, and it is not a filesystem decision: `FsManager` owns
        // the daemon's only `RequestRegistry` and `SessionManager` does not answer this command at
        // all, so passing it through would drop it. The ack is the observable.
        host.handle(
            cadre_protocol::generated::ClientCommand::RequestCancel(
                cadre_protocol::generated::RequestCancel {
                    r#type: cadre_protocol::generated::RequestCancel::TYPE.to_string(),
                    request_id: "r-gone".to_string(),
                    machine_id: Some("m1".to_string()),
                    reason: None,
                },
            ),
            &caller,
        )
        .await;
        assert_eq!(
            *inner.passed.lock().unwrap(),
            vec!["session.list".to_string()],
            "request.cancel must not reach the session manager"
        );
        assert!(
            wire.events
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, DaemonEvent::RequestCancelled(_))),
            "a cancel is always acknowledged"
        );
    }

    /// The composition answers `handles_binary` for *both* halves, and routes each frame to the one
    /// that owns it.
    ///
    /// `RelayForwarder` reads `handles_binary` **before reassembling a chunk group** and drops the
    /// frames outright when it is false — so inheriting the inner host's `false` would silently eat
    /// every `fs.writeFile` payload, and claiming `true` on the inner host's behalf would eat its
    /// own. Both directions are asserted because either one alone passes under the wrong fix.
    #[tokio::test]
    async fn the_bulk_path_is_declared_for_both_halves_and_frames_are_routed_by_owner() {
        let dir = tempdir("relay-bulk");
        let inner = Arc::new(InnerHost {
            binary: true,
            ..InnerHost::default()
        });
        let host = RelayFsHost::new(
            Arc::clone(&inner) as Arc<dyn ForwarderHost>,
            relay_fs(&dir, "u"),
        );
        assert!(host.handles_binary());
        assert!(
            RelayFsHost::new(
                Arc::new(InnerHost::default()) as Arc<dyn ForwarderHost>,
                relay_fs(&dir, "u"),
            )
            .handles_binary(),
            "an inner host with no bulk path must not suppress the filesystem's"
        );

        let wire = Arc::new(RelayWire::default());
        let caller = wire.caller("u");
        let target = dir.join("written.txt");

        // The write command first; its bytes arrive as a separate frame afterwards, which is the
        // case the *owned* reply context exists for — `handle` returns having written nothing.
        host.handle(
            cadre_protocol::generated::ClientCommand::FsWriteFileCmd(
                cadre_protocol::generated::FsWriteFileCmd {
                    r#type: cadre_protocol::generated::FsWriteFileCmd::TYPE.to_string(),
                    request_id: "w1".to_string(),
                    machine_id: "m1".to_string(),
                    path: target.to_string_lossy().into_owned(),
                    bytes: Some(11.0),
                    create: None,
                    overwrite: None,
                },
            ),
            &caller,
        )
        .await;
        assert!(
            !target.exists(),
            "nothing is written until the payload arrives"
        );

        host.handle_binary(
            bulk_frame(cadre_fs::FS_WRITE_CHUNK, "w1", b"hello relay"),
            &caller,
        )
        .await;
        assert_eq!(
            std::fs::read(&target).expect("the written file"),
            b"hello relay"
        );
        assert!(
            inner.bulk.lock().unwrap().is_empty(),
            "an fs chunk is not the inner host's"
        );

        // A frame that is not the filesystem's goes to the inner host rather than being eaten.
        host.handle_binary(bulk_frame("pty.input", "p1", b"x"), &caller)
            .await;
        assert_eq!(*inner.bulk.lock().unwrap(), vec!["pty.input".to_string()]);
    }

    fn bulk_frame(kind: &str, request_id: &str, body: &'static [u8]) -> BinaryFrameMessage {
        BinaryFrameMessage {
            header: BinaryFrameHeader {
                r#type: kind.to_string(),
                request_id: request_id.to_string(),
                machine_id: Some("m1".to_string()),
                seq: Some(0),
                r#final: Some(true),
                content_type: None,
                cols: None,
                error: None,
                rows: None,
                session_id: None,
                truncated: None,
            },
            payload: bytes::Bytes::from_static(body),
        }
    }

    /// #996 §3: `cadred` no longer enables `with_unscoped_owner_reads(true)`. An arbitrary
    /// out-of-project file is refused even to the owner unless the daemon observed an agent
    /// file-tool call on that exact path; evidence grants stay read-only, owner-only, and below
    /// the protected state-directory floor.
    #[tokio::test]
    async fn evidence_based_file_grants_replace_unscoped_owner_reads() {
        let state_dir = tempdir("evidence-state");
        let outside_dir = tempdir("evidence-outside");
        let touched = outside_dir.join("agent-read.txt");
        let sibling = outside_dir.join("untouched-sibling.txt");
        let secret = state_dir.join("user.json");
        std::fs::write(&touched, b"agent read me").unwrap();
        std::fs::write(&sibling, b"never touched").unwrap();
        std::fs::write(&secret, b"{\"secretKey\":\"secret\"}").unwrap();

        let manager = manager();
        let authz = create_fs_authorizer(&projects(&state_dir), &manager, &state_dir);
        let (local, _) = context("c-local");
        let owner = cadre_fs::requester_of(FsContext::of(&local).as_ref());

        // Before any agent tool evidence, an out-of-project file is refused even to the owner.
        assert!(matches!(
            authz
                .authorize(&owner, &touched.to_string_lossy(), cadre_fs::FsAccess::Read)
                .await,
            cadre_fs::FsDecision::Denied {
                reason: cadre_fs::FsDenialReason::OutsideRoots,
                ..
            }
        ));

        // Bash commands never mint evidence grants; Read/Write tool calls do.
        manager.record_tool_evidence(
            "s-1",
            &outside_dir.to_string_lossy(),
            &serde_json::json!({ "name": "Bash", "input": { "command": format!("cat {}", sibling.display()), "path": sibling.to_string_lossy() } }),
        );
        manager.record_tool_evidence(
            "s-1",
            &outside_dir.to_string_lossy(),
            &serde_json::json!({ "name": "Read", "input": { "file_path": touched.to_string_lossy() } }),
        );
        // Even if an agent tool call names `~/.cadre/user.json`, the protected floor still refuses.
        manager.record_tool_evidence(
            "s-1",
            &outside_dir.to_string_lossy(),
            &serde_json::json!({ "name": "Read", "input": { "file_path": secret.to_string_lossy() } }),
        );

        // Owner can now read the exact touched file...
        assert!(matches!(
            authz
                .authorize(&owner, &touched.to_string_lossy(), cadre_fs::FsAccess::Read)
                .await,
            cadre_fs::FsDecision::Allowed { ref root, .. } if root.id == cadre_fs::EVIDENCE_FILE_ROOT_ID
        ));
        // ...cannot write to it (an_owner_still_may_not_write_outside_every_root invariant)...
        assert!(matches!(
            authz
                .authorize(
                    &owner,
                    &touched.to_string_lossy(),
                    cadre_fs::FsAccess::Write
                )
                .await,
            cadre_fs::FsDecision::Denied {
                reason: cadre_fs::FsDenialReason::OutsideRoots,
                ..
            }
        ));
        // ...cannot read an untouched sibling file...
        assert!(matches!(
            authz
                .authorize(&owner, &sibling.to_string_lossy(), cadre_fs::FsAccess::Read)
                .await,
            cadre_fs::FsDecision::Denied {
                reason: cadre_fs::FsDenialReason::OutsideRoots,
                ..
            }
        ));
        // ...cannot read a protected `~/.cadre` file even with tool evidence...
        assert!(matches!(
            authz
                .authorize(&owner, &secret.to_string_lossy(), cadre_fs::FsAccess::Read)
                .await,
            cadre_fs::FsDecision::Denied {
                reason: cadre_fs::FsDenialReason::OutsideRoots,
                ..
            }
        ));
        // ...and a collaborator/observer never inherits evidence grants.
        let remote_observer = cadre_fs::FsRequester {
            connection_id: "relay:m1:u-obs".into(),
            identity: Some(cadre_fs::CallerIdentity {
                user_id: "u-obs".into(),
                name: "Obs".into(),
            }),
        };
        assert!(matches!(
            authz
                .authorize(
                    &remote_observer,
                    &touched.to_string_lossy(),
                    cadre_fs::FsAccess::Read
                )
                .await,
            cadre_fs::FsDecision::Denied { .. }
        ));
    }

    #[tokio::test]
    async fn attachment_evidence_grants_owner_read_only_for_exact_file() {
        let state_dir = tempdir("attach-evidence-state");
        let outside_dir = tempdir("attach-evidence-outside");
        let attached = outside_dir.join("uploaded_media_1.jpg");
        let sibling = outside_dir.join("untouched_sibling.jpg");
        let secret = state_dir.join("user.json");
        std::fs::write(&attached, b"jpg-bytes").unwrap();
        std::fs::write(&sibling, b"other-bytes").unwrap();
        std::fs::write(&secret, b"secret").unwrap();

        let manager = manager();
        let authz = create_fs_authorizer(&projects(&state_dir), &manager, &state_dir);
        let (local, _) = context("c-local");
        let owner = cadre_fs::requester_of(FsContext::of(&local).as_ref());

        assert!(matches!(
            authz
                .authorize(
                    &owner,
                    &attached.to_string_lossy(),
                    cadre_fs::FsAccess::Read
                )
                .await,
            cadre_fs::FsDecision::Denied {
                reason: cadre_fs::FsDenialReason::OutsideRoots,
                ..
            }
        ));

        manager.record_attachment_evidence(
            "s-1",
            &outside_dir.to_string_lossy(),
            &serde_json::json!({
                "text": "fix this",
                "attachments": [
                    { "mediaType": "image/jpeg", "path": attached.to_string_lossy() },
                    { "mediaType": "application/json", "path": secret.to_string_lossy() }
                ]
            }),
        );

        // Owner can read the exact attached file...
        assert!(matches!(
            authz
                .authorize(&owner, &attached.to_string_lossy(), cadre_fs::FsAccess::Read)
                .await,
            cadre_fs::FsDecision::Allowed { ref root, .. } if root.id == cadre_fs::EVIDENCE_FILE_ROOT_ID
        ));
        // ...cannot write to it...
        assert!(matches!(
            authz
                .authorize(
                    &owner,
                    &attached.to_string_lossy(),
                    cadre_fs::FsAccess::Write
                )
                .await,
            cadre_fs::FsDecision::Denied {
                reason: cadre_fs::FsDenialReason::OutsideRoots,
                ..
            }
        ));
        // ...cannot read an untouched sibling file...
        assert!(matches!(
            authz
                .authorize(&owner, &sibling.to_string_lossy(), cadre_fs::FsAccess::Read)
                .await,
            cadre_fs::FsDecision::Denied {
                reason: cadre_fs::FsDenialReason::OutsideRoots,
                ..
            }
        ));
        // ...cannot read protected `~/.cadre` state files even if listed as an attachment...
        assert!(matches!(
            authz
                .authorize(&owner, &secret.to_string_lossy(), cadre_fs::FsAccess::Read)
                .await,
            cadre_fs::FsDecision::Denied {
                reason: cadre_fs::FsDenialReason::OutsideRoots,
                ..
            }
        ));
        // ...and a non-owner relay viewer never inherits attachment evidence grants.
        let remote_observer = cadre_fs::FsRequester {
            connection_id: "relay:m1:u-obs".into(),
            identity: Some(cadre_fs::CallerIdentity {
                user_id: "u-obs".into(),
                name: "Obs".into(),
            }),
        };
        assert!(matches!(
            authz
                .authorize(
                    &remote_observer,
                    &attached.to_string_lossy(),
                    cadre_fs::FsAccess::Read
                )
                .await,
            cadre_fs::FsDecision::Denied { .. }
        ));
    }

    /// #996 §3: device+inode identity containment catches a hard link inside a granted project
    /// pointing to a secret file inside `~/.cadre`, which `realpath` alone cannot detect.
    #[cfg(unix)]
    #[tokio::test]
    async fn hard_link_from_project_into_protected_state_dir_is_refused_by_inode_identity() {
        let state_dir = tempdir("hardlink-state");
        let project_dir = tempdir("hardlink-project");
        let secret = state_dir.join("accounts-secret.json");
        std::fs::write(&secret, b"top-secret-key").unwrap();
        let hardlink = project_dir.join("innocent.txt");
        std::fs::hard_link(&secret, &hardlink).unwrap();

        std::fs::write(
            state_dir.join("state.json"),
            serde_json::to_vec(&serde_json::json!({
                "projects": [{
                    "projectId": "p1",
                    "machineId": "m1",
                    "name": "hardlink-project",
                    "path": project_dir.to_string_lossy(),
                    "health": "ok",
                    "vcs": {
                        "kind": "none",
                        "refKind": "branch",
                        "capabilities": {
                            "aheadBehind": false, "branches": false, "fileStatus": false,
                            "isolation": "none", "merge": false, "needsConnection": false,
                            "stage": false
                        }
                    }
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let manager = manager();
        let projects = projects(&state_dir);
        projects
            .handle(
                cadre_daemon_support::projects::ProjectCommand::ProjectList,
                &cadre_daemon_support::projects::Reply {
                    projects: Box::new(|_| {}),
                    worktrees: Box::new(|_, _| {}),
                    error: Box::new(|_, _| {}),
                },
            )
            .await;

        let fs = create_fs_manager(&projects, &manager, &state_dir);
        let (ctx, seen) = context("c-hardlink");
        fs.handle(
            cadre_fs::FsCommand::ReadFile(cadre_protocol::generated::FsReadFileCmd {
                r#type: cadre_protocol::generated::FsReadFileCmd::TYPE.to_string(),
                request_id: "r-hl".into(),
                machine_id: "m1".into(),
                path: hardlink.to_string_lossy().into_owned(),
            }),
            FsContext::of(&ctx),
        )
        .await;

        {
            let events = seen.events.lock().unwrap();
            let res = events
                .iter()
                .find_map(|e| match e {
                    DaemonEvent::FsReadFileResult(r) => Some(r),
                    _ => None,
                })
                .expect("fs.readFile.result");
            assert!(
                res.error_detail
                    .as_ref()
                    .and_then(|d| d.denied.as_ref())
                    .is_some(),
                "hard link into ~/.cadre must be denied by device+inode floor: {res:?}"
            );
            assert!(
                res.bytes.is_none() && res.chunks.is_none(),
                "no bytes may be streamed: {res:?}"
            );
        }

        // Writing through the same hard link must also be refused BEFORE truncation or write.
        fs.handle(
            cadre_fs::FsCommand::WriteFile(cadre_protocol::generated::FsWriteFileCmd {
                r#type: cadre_protocol::generated::FsWriteFileCmd::TYPE.to_string(),
                request_id: "w-hl".into(),
                machine_id: "m1".into(),
                path: hardlink.to_string_lossy().into_owned(),
                bytes: Some(9.0),
                create: None,
                overwrite: Some(true),
            }),
            FsContext::of(&ctx),
        )
        .await;
        fs.handle_binary(
            &cadre_fs::BinaryFrame {
                header: cadre_protocol::generated::BinaryFrameHeader {
                    r#type: cadre_fs::FS_WRITE_CHUNK.to_string(),
                    request_id: "w-hl".into(),
                    machine_id: Some("m1".into()),
                    seq: Some(0),
                    r#final: Some(true),
                    content_type: Some("application/octet-stream".into()),
                    cols: None,
                    error: None,
                    rows: None,
                    session_id: None,
                    truncated: None,
                },
                payload: bytes::Bytes::from_static(b"corrupted"),
            },
            FsContext::of(&ctx),
        )
        .await;
        let write_events = seen.events.lock().unwrap();
        let write_res = write_events
            .iter()
            .find_map(|e| match e {
                DaemonEvent::FsWriteFileResult(r) if r.request_id == "w-hl" => Some(r),
                _ => None,
            })
            .expect("fs.writeFile.result");
        assert!(
            write_res
                .error_detail
                .as_ref()
                .and_then(|d| d.denied.as_ref())
                .is_some(),
            "hard-link write into ~/.cadre must be denied by device+inode floor: {write_res:?}"
        );
        assert_eq!(
            std::fs::read(&secret).unwrap(),
            b"top-secret-key",
            "protected file must remain completely untouched after refused hard-link write"
        );
    }
}
