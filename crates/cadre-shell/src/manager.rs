//! Plain shell terminals, as `cadred` owns them. Port of `packages/daemon/src/shell/manager.ts`.
//!
//! A terminal here is a **panel**, not a session: it has its own cwd, it resizes, several exist per
//! project, entering one costs nothing, and it is attached to no conversation. What it reuses is
//! the byte path — [`crate::bytes::ShellBytes`] — because forking that would double three subtle
//! mechanisms for nothing. What it does **not** reuse is anything session-shaped: not the turn
//! lease, not `session.event`, not the relay's per-session key lifecycle.
//!
//! # Why this is a separate manager
//!
//! Because every operation on it is authorized against a different question than a session's, and
//! mixing the two would put a `sessionId`-shaped hole in the middle of it. A session manager keys
//! terminals, roles, presence and turns by session; a shell has no session, so every one of those
//! lookups would receive `undefined` — and `undefined` is a key, which is how two terminals end up
//! sharing one entry.
//!
//! # Authorization is the feature
//!
//! Every handler below starts with the same two calls — [`authorize_shell`] for "may this caller
//! have terminals at all" and [`owns_terminal`] for "may it have *this* one" — and so does
//! [`ShellManager::broadcast`], because §4 is explicit that **authorization also governs broadcast
//! selection**: omitting a terminal from a client's UI is not a boundary. There is deliberately no
//! path that reaches a terminal having checked only one of the two, and no event about a terminal
//! leaves this type through a global handler that would fan it out to every connection.
//!
//! # Two places this port is stricter than the TypeScript
//!
//! Recorded here because they are the only differences a caller can observe.
//!
//! 1. **A client-supplied `cwd` is checked before anything is spawned.** `manager.ts` passes it
//!    through untouched, which is right about containment (a shell can `cd` anywhere) and wrong
//!    about `.`: measured, that opens the shell in the *daemon's* working directory while telling
//!    every viewer the cwd is `.`. See [`crate::cwd`] for the table.
//! 2. **A subscriber's authorization is re-derived from the live connection**, not from the
//!    identity snapshot taken at attach. `attach` in TypeScript captures `requesterOf(ctx)` once,
//!    so a connection that re-introduces itself as a different principal keeps receiving the first
//!    principal's bytes until it sends another command. Reading the identity off the context per
//!    frame closes that, and costs an uncontended mutex read on a path that is already
//!    base64-encoding the same bytes.
//!
//! # Concurrency, which is where a port of a single-threaded original goes wrong
//!
//! `manager.ts` needs no lock: Node runs every handler to completion on one thread, so "count, then
//! reserve" is atomic for free and no window exists between authorizing a caller and acting for it.
//! Neither is true here, and three consequences are handled explicitly rather than inherited:
//!
//! 1. **The lock is never held across foreign code.** `open` reserves a counted slot, releases the
//!    lock, spawns the process and builds the byte path, then fills the slot. Holding it across
//!    either would put a caller-supplied closure — [`ShellBytesFactory`], `role_for` — in a position
//!    to re-enter a non-reentrant mutex on the same thread, and "the daemon deadlocks" is a worse
//!    failure than any it would prevent. `State::opening` is what keeps the caps atomic meanwhile.
//! 2. **The authorization that admitted an `open` is re-asked once the terminal exists**, because a
//!    revocation landing in between would otherwise find nothing to retire and leave an orphan. See
//!    phase four of [`ShellManager::open`].
//! 3. **What is deliberately *not* closed**: an operation authorized under the lock acts after
//!    releasing it, so a `revoke` landing in that window can retire a terminal microseconds after a
//!    `shell.snapshot` was built for the principal who owned it. That is check-then-use, and the
//!    same limit `cadre_fs::authorizer` records for paths. It is bounded rather than open — the
//!    caller *was* authorized when the operation began, and the alternative is holding this lock
//!    across a byte-path call, which is item 1 again.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, Weak};

use base64::Engine as _;
use cadre_fs::paths::Flavor;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, ShellClosed, ShellClosedReason, ShellError, ShellInfo,
    ShellListResult, ShellOpened, ShellWriter,
};
use cadre_transport::ReplyContext;

use crate::authorizer::{
    authorize_shell, owns_terminal, ElevationProbe, ShellAuthorizerDeps, ShellDenialReason,
    ShellRequester, ShellRoleResolver,
};
use crate::bytes::{
    RealShellProcess, ShellBytes, ShellBytesFactory, ShellBytesRequest, ShellProcess, ShellSink,
};
use crate::cwd::check_cwd;
use crate::registry::ShellProcessRegistry;

/// Per-principal ceiling. Eight panels is more than anyone drives; past that it is a leak or a loop.
pub const DEFAULT_MAX_SHELLS_PER_PRINCIPAL: usize = 8;
/// Per-project ceiling, so one checkout cannot spend the whole per-principal budget.
pub const DEFAULT_MAX_SHELLS_PER_PROJECT: usize = 4;
/// Global ceiling, and the one that is not redundant.
///
/// Individually bounded rings are collectively unbounded (§5), and each shell is also a process,
/// descriptors, timers and a queue. With relay sharing this daemon can hold terminals for more than
/// one principal, so a per-principal cap alone multiplies by however many principals exist.
pub const DEFAULT_MAX_SHELLS_GLOBAL: usize = 16;
/// Opens allowed per principal inside [`DEFAULT_SHELL_OPEN_WINDOW_MS`].
pub const DEFAULT_SHELL_OPEN_BURST: usize = 10;
pub const DEFAULT_SHELL_OPEN_WINDOW_MS: i64 = 10_000;

/// 80x24 is the VT100 default; a shell that opened at some other size would surprise a `stty`
/// reader. Not in the JSON Schema artifact — it is a plain export of `protocol/src/shell.ts` — so
/// it is restated here rather than imported from a `$defs` that has no room for it.
pub const DEFAULT_SHELL_COLS: u16 = 80;
pub const DEFAULT_SHELL_ROWS: u16 = 24;
/// The schema's own ceiling on terminal geometry. Restated for the same reason, and used to clamp:
/// the generated Rust types carry `i64` with no bound, so a hand-built command could otherwise ask
/// this daemon to allocate a screen buffer of 2^31 columns.
pub const MAX_TERMINAL_COLS: i64 = 1000;
pub const MAX_TERMINAL_ROWS: i64 = 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ShellLimits {
    pub per_principal: usize,
    pub per_project: usize,
    pub global: usize,
    pub open_burst: usize,
    pub open_window_ms: i64,
}

impl Default for ShellLimits {
    fn default() -> Self {
        Self {
            per_principal: DEFAULT_MAX_SHELLS_PER_PRINCIPAL,
            per_project: DEFAULT_MAX_SHELLS_PER_PROJECT,
            global: DEFAULT_MAX_SHELLS_GLOBAL,
            open_burst: DEFAULT_SHELL_OPEN_BURST,
            open_window_ms: DEFAULT_SHELL_OPEN_WINDOW_MS,
        }
    }
}

/// A terminal has been torn down, **after** its ring was cleared and its process killed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetiredTerminal {
    pub terminal_id: String,
    pub reason: ShellClosedReason,
    /// The point of this struct. §7 requires the ring cleared on close and on revocation, and
    /// without a number to read, that requirement is a claim about this process's heap that nothing
    /// outside can check.
    pub retained_bytes: u64,
}

/// Where a shell starts when the caller names a project rather than a directory. Aliased because
/// it appears in three signatures, and a reader who has to re-parse `Arc<dyn Fn(&str) -> …>` at
/// each of them is not reading what the field means.
pub type ProjectCwdResolver = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
/// The daemon's own default working directory, and the ISO-8601 clock. Same reason.
pub type StringSource = Arc<dyn Fn() -> String + Send + Sync>;
/// Epoch milliseconds, for the open-rate window.
pub type MillisSource = Arc<dyn Fn() -> i64 + Send + Sync>;
/// Told when a terminal has been torn down, its ring cleared and its process killed.
pub type RetiredSink = Arc<dyn Fn(RetiredTerminal) + Send + Sync>;

type SpawnShellFn = Arc<
    dyn Fn(&cadre_adapter::pty::SpawnShellOptions) -> Result<Arc<dyn ShellProcess>, std::io::Error>
        + Send
        + Sync,
>;

struct Terminal {
    terminal_id: String,
    /// The authenticated principal this terminal belongs to — **not** the connection that opened
    /// it. A connection is ephemeral, panels are hidden rather than closed, and a terminal must
    /// survive a reload; keying ownership by connection would close it on every window refresh.
    owner_user_id: String,
    cwd: String,
    project_id: Option<String>,
    shell: String,
    created_at: String,
    bytes: Arc<dyn ShellBytes>,
    process: Arc<dyn ShellProcess>,
    /// The one connection that may write and resize (§6). `None` when nobody holds the keyboard.
    controller: Option<String>,
}

/// A terminal that has been counted but does not exist yet.
///
/// Exists for exactly as long as `open`'s phase two — the process spawn and the byte-path
/// construction — runs without the lock. It carries the two fields the caps are counted by and
/// nothing else, because nothing else is decided yet.
struct Reservation {
    owner_user_id: String,
    project_id: Option<String>,
}

struct State {
    terminals: BTreeMap<String, Terminal>,
    /// Reservations held by an `open` in flight. **Counted as terminals** by
    /// [`ShellManager::limit_refusal`]; without that, two concurrent opens both see room for the
    /// last slot and the cap admits one more terminal than it states.
    opening: BTreeMap<String, Reservation>,
    /// Connections authorized at least once, and therefore tellable about terminals.
    viewers: BTreeMap<String, Arc<ReplyContext>>,
    /// Open timestamps per principal, for the rate limit. Pruned on use, never on a timer.
    opens: BTreeMap<String, Vec<i64>>,
    stopped: bool,
}

struct Inner {
    limits: ShellLimits,
    flavor: Flavor,
    role_for: ShellRoleResolver,
    is_elevated: ElevationProbe,
    spawn: SpawnShellFn,
    bytes: ShellBytesFactory,
    new_id: StringSource,
    now: StringSource,
    now_ms: MillisSource,
    cwd_for_project: Option<ProjectCwdResolver>,
    default_cwd: StringSource,
    registry: Option<Arc<ShellProcessRegistry>>,
    on_retired: Option<RetiredSink>,
    state: Mutex<State>,
    reply_commands: std::sync::OnceLock<crate::reply_commands::ReplyCommands>,
}

impl Inner {
    fn auth_deps(&self) -> ShellAuthorizerDeps {
        ShellAuthorizerDeps {
            role_for: Arc::clone(&self.role_for),
            is_elevated: Arc::clone(&self.is_elevated),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// The terminals this daemon is running.
pub struct ShellManager {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for ShellManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShellManager")
            .field("count", &self.count())
            .finish_non_exhaustive()
    }
}

/// Assemble a [`ShellManager`].
///
/// A builder rather than a struct literal because two of the dependencies have no honest default —
/// a role resolver omitted would be a policy decided by omission, and a byte path omitted would be
/// a terminal that produces no output — while the other ten do.
pub struct ShellManagerBuilder {
    role_for: ShellRoleResolver,
    bytes: ShellBytesFactory,
    is_elevated: Option<ElevationProbe>,
    spawn: Option<SpawnShellFn>,
    new_id: Option<StringSource>,
    now: Option<StringSource>,
    now_ms: Option<MillisSource>,
    cwd_for_project: Option<ProjectCwdResolver>,
    default_cwd: Option<StringSource>,
    limits: ShellLimits,
    flavor: Flavor,
    registry: Option<Arc<ShellProcessRegistry>>,
    on_retired: Option<RetiredSink>,
}

impl ShellManagerBuilder {
    #[must_use]
    pub fn is_elevated(mut self, probe: ElevationProbe) -> Self {
        self.is_elevated = Some(probe);
        self
    }

    #[must_use]
    pub fn spawn(mut self, spawn: SpawnShellFn) -> Self {
        self.spawn = Some(spawn);
        self
    }

    #[must_use]
    pub fn new_id(mut self, new_id: StringSource) -> Self {
        self.new_id = Some(new_id);
        self
    }

    #[must_use]
    pub fn now(mut self, now: StringSource) -> Self {
        self.now = Some(now);
        self
    }

    #[must_use]
    pub fn now_ms(mut self, now_ms: MillisSource) -> Self {
        self.now_ms = Some(now_ms);
        self
    }

    /// Where a shell starts when the caller names a project rather than a directory.
    #[must_use]
    pub fn cwd_for_project(mut self, resolve: ProjectCwdResolver) -> Self {
        self.cwd_for_project = Some(resolve);
        self
    }

    /// Where a shell starts when the caller names neither.
    #[must_use]
    pub fn default_cwd(mut self, cwd: StringSource) -> Self {
        self.default_cwd = Some(cwd);
        self
    }

    #[must_use]
    pub fn limits(mut self, limits: ShellLimits) -> Self {
        self.limits = limits;
        self
    }

    /// Which platform's path spellings a client-supplied `cwd` is judged by. Injected for the same
    /// reason `cadre_fs` injects it: the Windows rules have to be testable from a POSIX box and
    /// vice versa, and a `cfg!` would make half of [`crate::cwd`]'s table unreachable.
    #[must_use]
    pub fn flavor(mut self, flavor: Flavor) -> Self {
        self.flavor = flavor;
        self
    }

    #[must_use]
    pub fn registry(mut self, registry: Arc<ShellProcessRegistry>) -> Self {
        self.registry = Some(registry);
        self
    }

    #[must_use]
    pub fn on_retired(mut self, sink: RetiredSink) -> Self {
        self.on_retired = Some(sink);
        self
    }

    #[must_use]
    pub fn build(self) -> ShellManager {
        ShellManager {
            inner: Arc::new(Inner {
                limits: self.limits,
                flavor: self.flavor,
                role_for: self.role_for,
                is_elevated: self.is_elevated.unwrap_or_else(|| {
                    Arc::new(|| {
                        static HOST_IS_ELEVATED: std::sync::OnceLock<bool> =
                            std::sync::OnceLock::new();
                        *HOST_IS_ELEVATED.get_or_init(|| {
                            cadre_adapter::pty::is_elevated(
                                cadre_adapter::path_search::Platform::host(),
                                &std::env::vars().collect(),
                                &cadre_adapter::pty::shell::can_list_dir,
                            )
                        })
                    })
                }),
                spawn: self
                    .spawn
                    .unwrap_or_else(|| Arc::new(RealShellProcess::spawn)),
                bytes: self.bytes,
                new_id: self
                    .new_id
                    .unwrap_or_else(|| Arc::new(|| uuid::Uuid::new_v4().to_string())),
                now: self.now.unwrap_or_else(|| {
                    Arc::new(|| {
                        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                    })
                }),
                now_ms: self
                    .now_ms
                    .unwrap_or_else(|| Arc::new(|| chrono::Utc::now().timestamp_millis())),
                cwd_for_project: self.cwd_for_project,
                default_cwd: self.default_cwd.unwrap_or_else(|| {
                    Arc::new(|| {
                        std::env::current_dir()
                            .map(|p| p.to_string_lossy().into_owned())
                            .unwrap_or_default()
                    })
                }),
                registry: self.registry,
                on_retired: self.on_retired,
                reply_commands: std::sync::OnceLock::new(),
                state: Mutex::new(State {
                    terminals: BTreeMap::new(),
                    opening: BTreeMap::new(),
                    viewers: BTreeMap::new(),
                    opens: BTreeMap::new(),
                    stopped: false,
                }),
            }),
        }
    }
}

impl ShellManager {
    /// Attach the local reply-command service before accepting connections.
    pub fn set_reply_commands(&self, commands: crate::reply_commands::ReplyCommands) {
        assert!(self.inner.reply_commands.set(commands).is_ok());
    }

    #[must_use]
    pub fn builder(role_for: ShellRoleResolver, bytes: ShellBytesFactory) -> ShellManagerBuilder {
        ShellManagerBuilder {
            role_for,
            bytes,
            is_elevated: None,
            spawn: None,
            new_id: None,
            now: None,
            now_ms: None,
            cwd_for_project: None,
            default_cwd: None,
            limits: ShellLimits::default(),
            flavor: Flavor::host(),
            registry: None,
            on_retired: None,
        }
    }

    /// Live terminals, for diagnostics and tests. **Never** a client-facing list — that one is
    /// authorized.
    #[must_use]
    pub fn count(&self) -> usize {
        self.inner.lock().terminals.len()
    }

    /// Where the live terminals are running, for a caller that has to know whether *anything* is
    /// using a directory. Not a client-facing list, for the reason [`Self::count`] gives.
    ///
    /// Exists for the worktree removal guard (#1138): a checkout can be a running agent's cwd, but it
    /// can equally be the cwd of a **terminal panel** — a build, a test watch, a `git rebase` the human
    /// started — and those live in this map rather than in the session roster. Deleting the directory
    /// under one of them is the same harm, so the guard has to see both. `ShellInfo.cwd` is the same
    /// field `shell.list` reports, so the two cannot disagree about where a terminal is.
    #[must_use]
    pub fn live_cwds(&self) -> Vec<String> {
        self.inner
            .lock()
            .terminals
            .values()
            .map(|terminal| terminal.cwd.clone())
            .collect()
    }

    /// Answer a `shell.*` command. Returns `false` for anything else, untouched.
    pub fn handle(&self, command: &ClientCommand, ctx: &Arc<ReplyContext>) -> bool {
        if self
            .inner
            .reply_commands
            .get()
            .is_some_and(|runs| runs.handle(command, ctx))
        {
            return true;
        }
        match command {
            ClientCommand::ShellOpen(open) => self.open(open, ctx),
            ClientCommand::ShellList(list) => self.list(list.request_id.as_deref(), ctx),
            ClientCommand::ShellAttach(attach) => {
                self.attach(&attach.target.terminal_id, attach.binary == Some(true), ctx);
            }
            ClientCommand::ShellDetach(detach) => self.detach(&detach.target.terminal_id, ctx),
            ClientCommand::ShellInput(input) => {
                self.input(&input.target.terminal_id, &input.data_b64, ctx);
            }
            ClientCommand::ShellResize(resize) => {
                self.resize(&resize.target.terminal_id, resize.cols, resize.rows, ctx);
            }
            ClientCommand::ShellSnapshotCmd(snapshot) => {
                self.snapshot(&snapshot.target.terminal_id, ctx);
            }
            ClientCommand::ShellClaim(claim) => self.claim(&claim.target.terminal_id, ctx),
            ClientCommand::ShellClose(close) => self.close(&close.target.terminal_id, ctx),
            _ => return false,
        }
        true
    }

    /// Resolve the caller, register it as a viewer, and hand back the principal — or refuse.
    ///
    /// **The single door.** Every handler goes through it, which is what makes "authorize every
    /// operation" checkable by reading this file rather than by remembering to.
    fn principal_for(
        &self,
        ctx: &Arc<ReplyContext>,
        request_id: Option<&str>,
        terminal_id: Option<&str>,
    ) -> Option<String> {
        let decision = authorize_shell(&requester_of(ctx), &self.inner.auth_deps());
        match decision {
            crate::authorizer::ShellDecision::Allowed { principal } => {
                self.inner
                    .lock()
                    .viewers
                    .insert(ctx.connection_id().to_string(), Arc::clone(ctx));
                Some(principal)
            }
            crate::authorizer::ShellDecision::Denied { reason } => {
                // Refused callers are never registered as viewers, so nothing this daemon
                // broadcasts later can reach them even if their role changes underneath a live
                // connection.
                self.inner.lock().viewers.remove(ctx.connection_id());
                reply_error(ctx, reason.message(), request_id, terminal_id);
                None
            }
        }
    }

    fn open(&self, command: &cadre_protocol::generated::ShellOpen, ctx: &Arc<ReplyContext>) {
        let request_id = command.request_id.as_deref();
        let Some(principal) = self.principal_for(ctx, request_id, None) else {
            return;
        };

        /*
         * **Phase one: every decision, under one lock, ending in a reservation.**
         *
         * §5 asks for caps "enforced atomically against concurrent opens". The TypeScript gets that
         * from the event loop as long as no `await` sits between counting and reserving; a thread
         * needs the lock to say the same thing. What it must *not* do is hold that lock across the
         * two slow, caller-supplied steps that follow — creating a process, and building the byte
         * path — because both are foreign code:
         *
         * - a [`ShellBytesFactory`] that emitted activity synchronously would call `broadcast_from`
         *   on this thread, which takes this same non-reentrant lock. Documenting "do not do that"
         *   is not a check; not holding the lock is.
         * - a process spawn is milliseconds of syscall during which nothing else could open, list
         *   or close a terminal.
         *
         * So the counted slot is reserved here and the terminal fills it in phase three.
         * `State::opening` is what keeps the caps honest in between: a reservation is counted
         * exactly as a live terminal is, so two concurrent opens cannot both see room for the last
         * one.
         */
        let reserved = {
            let mut state = self.inner.lock();
            if state.stopped {
                drop(state);
                reply_error(ctx, "this daemon is shutting down", request_id, None);
                return;
            }
            if let Some(refusal) =
                self.limit_refusal(&mut state, &principal, command.project_id.as_deref())
            {
                drop(state);
                reply_error(ctx, &refusal, request_id, None);
                return;
            }
            /*
             * The rate token is spent **here**, on the *attempt*, not on the spawn.
             *
             * `manager.ts` records it immediately before `spawnShell` so that a failing spawn still
             * costs one — its reasoning being that a caller whose every open fails adds nothing to
             * `terminals`, so no count cap engages and it can ask as fast as the socket allows.
             * Every refusal between there and here has the same property, and this port adds two
             * more of them (an unknown project, and a `cwd` this daemon will not resolve), so
             * charging from the first point past the limit check is the same argument applied to
             * the same set of exits rather than to the one that existed when it was written.
             */
            state
                .opens
                .entry(principal.clone())
                .or_default()
                .push((self.inner.now_ms)());
            /*
             * A named project has to **be** one.
             *
             * `projectId` is what the per-project cap counts against and it arrives from the
             * client, so an unchecked one is a cap a caller opts out of by inventing a project per
             * terminal. Resolving it against the daemon's own project list is what makes the
             * association daemon-derived.
             */
            let mut project_cwd = None;
            if let Some(project_id) = command.project_id.as_deref() {
                project_cwd = self
                    .inner
                    .cwd_for_project
                    .as_ref()
                    .and_then(|f| f(project_id));
                if project_cwd.is_none() {
                    drop(state);
                    reply_error(
                        ctx,
                        &format!("this daemon has no project {project_id}"),
                        request_id,
                        None,
                    );
                    return;
                }
            }
            /*
             * `cwd` is checked, and only the *client-supplied* one is. See `crate::cwd`: this is
             * not containment — a shell can `cd` anywhere its OS user can reach the moment it
             * starts — it is the daemon declining to resolve a caller's path against its own
             * working directory and then report the unresolved spelling back as the answer.
             */
            let cwd = match command.cwd.as_deref() {
                Some(requested) => {
                    if let Err(refusal) = check_cwd(self.inner.flavor, requested) {
                        drop(state);
                        reply_error(ctx, &refusal.message(), request_id, None);
                        return;
                    }
                    requested.to_string()
                }
                None => project_cwd.unwrap_or_else(|| (self.inner.default_cwd)()),
            };
            let cols = clamp_geometry(command.cols, DEFAULT_SHELL_COLS, MAX_TERMINAL_COLS);
            let rows = clamp_geometry(command.rows, DEFAULT_SHELL_ROWS, MAX_TERMINAL_ROWS);
            // Minted here and never reused, not even after this terminal is closed: §7 requires
            // that a terminal id is never reused across principals, and the cheapest way to
            // guarantee that is never to reuse one at all.
            let terminal_id = (self.inner.new_id)();
            /*
             * A minted id that is already in use is refused rather than inserted over.
             *
             * The default generator is a v4 UUID, so this cannot happen by chance — but `new_id` is
             * *injected*, and `BTreeMap::insert` returns the displaced value rather than refusing.
             * A collision would therefore drop a live terminal out of the map with its ring
             * uncleared and its process unkilled: an orphan nobody can name, and one that no longer
             * counts against any cap. Three lines to make that unrepresentable.
             */
            if state.terminals.contains_key(&terminal_id)
                || state.opening.contains_key(&terminal_id)
            {
                drop(state);
                reply_error(
                    ctx,
                    "could not name a terminal; try again",
                    request_id,
                    None,
                );
                return;
            }
            state.opening.insert(
                terminal_id.clone(),
                Reservation {
                    owner_user_id: principal.clone(),
                    project_id: command.project_id.clone(),
                },
            );
            (terminal_id, cwd, cols, rows)
        };
        let (terminal_id, cwd, cols, rows) = reserved;

        // **Phase two: the foreign code, with no lock held.**
        let process = match (self.inner.spawn)(&cadre_adapter::pty::SpawnShellOptions {
            cwd: cwd.clone(),
            cols,
            rows,
            shell: None,
            env: None,
        }) {
            Ok(process) => process,
            Err(err) => {
                self.inner.lock().opening.remove(&terminal_id);
                // A cwd that does not exist, a shell that is not executable, a PTY that could not
                // be allocated. Reported rather than propagated: the caller asked for a panel and
                // gets a refusal it can render.
                reply_error(
                    ctx,
                    &format!("could not start a terminal: {err}"),
                    request_id,
                    None,
                );
                return;
            }
        };
        let weak = Arc::downgrade(&self.inner);
        let activity_id = terminal_id.clone();
        let bytes = (self.inner.bytes)(ShellBytesRequest {
            terminal_id: terminal_id.clone(),
            channel: process.channel(),
            // Straight to this terminal's authorized viewers. Never through a global event handler:
            // that is the fan-out that would put one principal's terminal activity on every
            // connection.
            on_activity: Arc::new(move |event| {
                if let Some(inner) = weak.upgrade() {
                    broadcast_from(&inner, &activity_id, &event);
                }
            }),
        });

        // **Phase three: fill the reservation.**
        let created_at = (self.inner.now)();
        let info = {
            let mut state = self.inner.lock();
            state.opening.remove(&terminal_id);
            // `stop_all` may have run while this was spawning, and it retires what is in
            // `terminals` — a terminal inserted afterwards would be one the shutdown sweep never
            // saw, which is "all shells die with cadred" broken by a race.
            if state.stopped {
                drop(state);
                process.close(true);
                bytes.dispose();
                bytes.clear_ring();
                reply_error(ctx, "this daemon is shutting down", request_id, None);
                return;
            }
            let terminal = Terminal {
                terminal_id: terminal_id.clone(),
                owner_user_id: principal.clone(),
                cwd,
                project_id: command.project_id.clone(),
                shell: process.shell().to_string(),
                created_at: created_at.clone(),
                bytes,
                process: Arc::clone(&process),
                // The opener holds the keyboard. Explicit rather than "whoever writes first" (§6),
                // and it is a *connection*, unlike ownership: the keyboard is about which view is
                // being typed into.
                controller: Some(ctx.connection_id().to_string()),
            };
            let info = info_for(&terminal, ctx.connection_id());
            state.terminals.insert(terminal_id.clone(), terminal);
            info
        };

        // Outside the lock: the registry writes a file, and `on_exit` may fire immediately for a
        // shell that died on the way up — both would re-enter it.
        if let Some(registry) = &self.inner.registry {
            registry.add(&terminal_id, process.pid(), process.shell(), &created_at);
        }
        let weak = Arc::downgrade(&self.inner);
        let exit_id = terminal_id.clone();
        process.on_exit(Box::new(move |exit_code| {
            if let Some(inner) = weak.upgrade() {
                // Natural exit reaps exactly the way an explicit close does (§5), including
                // clearing the ring.
                retire(
                    &inner,
                    &exit_id,
                    ShellClosedReason::Exited,
                    Some(i64::from(exit_code)),
                );
            }
        }));

        /*
         * **Phase four: was this principal still allowed, by the time the terminal existed?**
         *
         * `principal_for` answered before the lock was taken, and `revoke` retires what is in
         * `terminals` *now* — so a revocation that lands in between finds nothing, and this open
         * would leave behind a terminal owned by a principal who no longer has a role. Every later
         * operation on it would be refused and its output would reach nobody, which sounds harmless
         * and is not: nothing would ever retire it, so the process would run and the global cap
         * would be one smaller for the life of the daemon.
         *
         * Re-asking once, here, closes that. The terminal is already in the map, so `retire` can
         * find it and do the full teardown — ring cleared, process killed, registry record removed.
         */
        let decision = authorize_shell(&requester_of(ctx), &self.inner.auth_deps());
        if !decision
            .principal()
            .is_some_and(|p| owns_terminal(p, &principal))
        {
            retire(&self.inner, &terminal_id, ShellClosedReason::Revoked, None);
            reply_error(ctx, ShellDenialReason::NotOwner.message(), request_id, None);
            return;
        }

        ctx.reply(&DaemonEvent::ShellOpened(ShellOpened {
            r#type: ShellOpened::TYPE.to_string(),
            request_id: request_id.map(str::to_string),
            terminal: info,
        }));
    }

    fn list(&self, request_id: Option<&str>, ctx: &Arc<ReplyContext>) {
        let Some(principal) = self.principal_for(ctx, request_id, None) else {
            return;
        };
        // The list is *derived from* authorization rather than filtered for presentation. An
        // unauthorized caller never reaches this line, and an authorized one sees only its own — so
        // there is no id here for anyone to then `shell.input` at.
        let terminals: Vec<ShellInfo> = {
            let state = self.inner.lock();
            state
                .terminals
                .values()
                .filter(|t| owns_terminal(&principal, &t.owner_user_id))
                .map(|t| info_for(t, ctx.connection_id()))
                .collect()
        };
        ctx.reply(&DaemonEvent::ShellListResult(ShellListResult {
            r#type: ShellListResult::TYPE.to_string(),
            request_id: request_id.map(str::to_string),
            terminals,
        }));
    }

    fn attach(&self, terminal_id: &str, wants_binary: bool, ctx: &Arc<ReplyContext>) {
        let Some(principal) = self.principal_for(ctx, None, Some(terminal_id)) else {
            return;
        };
        let Some((bytes, owner, controlling)) =
            self.with_terminal(&principal, terminal_id, ctx, |t| {
                (
                    Arc::clone(&t.bytes),
                    t.owner_user_id.clone(),
                    t.controller.as_deref() == Some(ctx.connection_id()),
                )
            })
        else {
            return;
        };
        // Same three-part negotiation as `pty.attach`: the client must be able to receive bytes,
        // the reply channel must have a byte path, and that path must be genuinely raw.
        let raw = wants_binary && ctx.raw_binary();
        bytes.attach(
            ctx.connection_id(),
            Arc::new(AuthorizedSink {
                deps: self.inner.auth_deps(),
                ctx: Arc::clone(ctx),
                owner,
                raw,
                bytes: Arc::downgrade(&bytes),
                connection_id: ctx.connection_id().to_string(),
            }),
        );
        ctx.reply(&writer_event(terminal_id, controlling));
    }

    fn detach(&self, terminal_id: &str, ctx: &Arc<ReplyContext>) {
        let Some(principal) = self.principal_for(ctx, None, Some(terminal_id)) else {
            return;
        };
        let Some(bytes) =
            self.with_terminal(&principal, terminal_id, ctx, |t| Arc::clone(&t.bytes))
        else {
            return;
        };
        bytes.detach(ctx.connection_id());
    }

    fn input(&self, terminal_id: &str, data_b64: &str, ctx: &Arc<ReplyContext>) {
        let Some(principal) = self.principal_for(ctx, None, Some(terminal_id)) else {
            return;
        };
        let Some((bytes, holds)) = self.with_terminal(&principal, terminal_id, ctx, |t| {
            (Arc::clone(&t.bytes), keyboard_state(t, ctx.connection_id()))
        }) else {
            return;
        };
        let Keyboard::Held = holds else {
            reply_error(ctx, holds.message(), None, Some(terminal_id));
            return;
        };
        // Refused rather than decoded leniently. The zod schema pins `dataB64` to a base64 alphabet
        // before a TypeScript daemon ever sees it; the generated Rust types carry no pattern check,
        // so a lenient decode here would silently deliver a *different* byte string to a live shell
        // than the one the sender wrote.
        let Ok(data) = base64::engine::general_purpose::STANDARD.decode(data_b64) else {
            reply_error(
                ctx,
                "this terminal input is not valid base64",
                None,
                Some(terminal_id),
            );
            return;
        };
        bytes.write(&data);
    }

    fn resize(&self, terminal_id: &str, cols: i64, rows: i64, ctx: &Arc<ReplyContext>) {
        let Some(principal) = self.principal_for(ctx, None, Some(terminal_id)) else {
            return;
        };
        let Some((bytes, holds)) = self.with_terminal(&principal, terminal_id, ctx, |t| {
            (Arc::clone(&t.bytes), keyboard_state(t, ctx.connection_id()))
        }) else {
            return;
        };
        // Resize follows the writer (§6). Two panes of one terminal measuring themselves would
        // otherwise resize it on every layout change in either, and the shell would redraw at
        // whichever size lost the race last.
        let Keyboard::Held = holds else {
            reply_error(ctx, holds.message(), None, Some(terminal_id));
            return;
        };
        bytes.resize(
            clamp_geometry(Some(cols), DEFAULT_SHELL_COLS, MAX_TERMINAL_COLS),
            clamp_geometry(Some(rows), DEFAULT_SHELL_ROWS, MAX_TERMINAL_ROWS),
        );
        // Everyone watching is told, because the size is a property of the terminal and every other
        // view is now letterboxing against a screen that changed shape.
        let snapshot = bytes.snapshot();
        broadcast_from(&self.inner, terminal_id, &snapshot);
    }

    fn snapshot(&self, terminal_id: &str, ctx: &Arc<ReplyContext>) {
        let Some(principal) = self.principal_for(ctx, None, Some(terminal_id)) else {
            return;
        };
        let Some(bytes) =
            self.with_terminal(&principal, terminal_id, ctx, |t| Arc::clone(&t.bytes))
        else {
            return;
        };
        // Authorized on the same terms as everything else, and that is §7's replay rule made
        // operative: the retained bytes never reach a principal who was not authorized when they
        // were captured, because the only principal who can ever reach them is the owner.
        ctx.reply(&bytes.snapshot());
    }

    fn claim(&self, terminal_id: &str, ctx: &Arc<ReplyContext>) {
        let Some(principal) = self.principal_for(ctx, None, Some(terminal_id)) else {
            return;
        };
        let already = {
            let mut state = self.inner.lock();
            let Some(terminal) = state.terminals.get_mut(terminal_id) else {
                drop(state);
                reply_error(
                    ctx,
                    ShellDenialReason::NotOwner.message(),
                    None,
                    Some(terminal_id),
                );
                return;
            };
            if !owns_terminal(&principal, &terminal.owner_user_id) {
                drop(state);
                reply_error(
                    ctx,
                    ShellDenialReason::NotOwner.message(),
                    None,
                    Some(terminal_id),
                );
                return;
            }
            if terminal.controller.as_deref() == Some(ctx.connection_id()) {
                true
            } else {
                terminal.controller = Some(ctx.connection_id().to_string());
                false
            }
        };
        if already {
            ctx.reply(&writer_event(terminal_id, true));
            return;
        }
        // Told to every authorized viewer, each from its own point of view: the one that just took
        // it learns it has it, and the one that just lost it learns that too — which is the whole
        // reason this is a message rather than a return value.
        broadcast_writer(&self.inner, terminal_id);
    }

    fn close(&self, terminal_id: &str, ctx: &Arc<ReplyContext>) {
        let Some(principal) = self.principal_for(ctx, None, Some(terminal_id)) else {
            return;
        };
        /*
         * Idempotent (§5), and **the same answer for "gone" as for "not yours"**.
         *
         * Closing a terminal that has already gone is the ordinary path — a panel closed twice, or
         * closed just as its shell exited — so it is answered rather than refused. The trap is that
         * answering *differently* for somebody else's terminal turns idempotency into an oracle: a
         * caller learns which ids exist on this machine by watching which are refused and which are
         * acknowledged.
         */
        let mine = {
            let state = self.inner.lock();
            state
                .terminals
                .get(terminal_id)
                .is_some_and(|t| owns_terminal(&principal, &t.owner_user_id))
        };
        if !mine {
            ctx.reply(&DaemonEvent::ShellClosed(ShellClosed {
                r#type: ShellClosed::TYPE.to_string(),
                terminal_id: terminal_id.to_string(),
                reason: ShellClosedReason::Closed,
                exit_code: None,
            }));
            return;
        }
        retire(&self.inner, terminal_id, ShellClosedReason::Closed, None);
    }

    /// Withdraw a principal's access, and everything it retained with it.
    ///
    /// §7: the ring is cleared on revocation as well as on close. A role that is taken away has to
    /// take the retained output with it, or the next thing that principal regains access to hands
    /// back the screen from before the revocation.
    pub fn revoke(&self, principal: &str) {
        if let Some(runs) = self.inner.reply_commands.get() {
            runs.revoke(principal);
        }
        let ids: Vec<String> = {
            let state = self.inner.lock();
            state
                .terminals
                .values()
                .filter(|t| t.owner_user_id == principal)
                .map(|t| t.terminal_id.clone())
                .collect()
        };
        for id in ids {
            retire(&self.inner, &id, ShellClosedReason::Revoked, None);
        }
    }

    /// A connection went away.
    ///
    /// The terminal does **not** close: ownership is by principal, and a panel must survive a
    /// reload (§4). What goes is the byte subscription — nothing will read those frames — and the
    /// keyboard, so the next view can take it rather than finding it held by a socket that no
    /// longer exists.
    pub fn on_disconnect(&self, connection_id: &str) {
        if let Some(runs) = self.inner.reply_commands.get() {
            runs.on_disconnect(connection_id);
        }
        let (subscriptions, released): (Vec<Arc<dyn ShellBytes>>, Vec<String>) = {
            let mut state = self.inner.lock();
            state.viewers.remove(connection_id);
            let mut bytes = Vec::new();
            let mut released = Vec::new();
            for terminal in state.terminals.values_mut() {
                bytes.push(Arc::clone(&terminal.bytes));
                if terminal.controller.as_deref() != Some(connection_id) {
                    continue;
                }
                terminal.controller = None;
                released.push(terminal.terminal_id.clone());
            }
            (bytes, released)
        };
        for bytes in subscriptions {
            bytes.detach(connection_id);
        }
        for terminal_id in released {
            broadcast_writer(&self.inner, &terminal_id);
        }
    }

    /// Kill whatever a *previous* daemon left running, before this one starts answering.
    ///
    /// `stop_all` keeps "all shells die with `cadred`" on every ordinary exit and cannot keep it on
    /// a crash — the pty master going away does not kill the child on either platform. This is the
    /// startup half of that contract, and its safety argument is in [`ShellProcessRegistry`].
    pub fn reconcile_orphans(&self) -> Vec<crate::registry::ShellProcessRecord> {
        self.inner
            .registry
            .as_ref()
            .map_or_else(Vec::new, |r| r.reconcile())
    }

    /// §5: all shells die with `cadred`.
    ///
    /// Synchronous, unlike the TypeScript's `async stopAll`. Nothing it does awaits: the kill is
    /// issued rather than waited for (`ShellHandle::close` documents why returning before the kill
    /// has been *issued* would let a process outlive the daemon), and a `Future` here would only
    /// add a way for a shutdown path to forget to poll it.
    pub fn stop_all(&self) {
        if let Some(runs) = self.inner.reply_commands.get() {
            runs.stop_all();
        }
        let ids: Vec<String> = {
            let mut state = self.inner.lock();
            state.stopped = true;
            state.terminals.keys().cloned().collect()
        };
        for id in ids {
            retire(&self.inner, &id, ShellClosedReason::DaemonStopping, None);
        }
        self.inner.lock().viewers.clear();
    }

    /// Run `f` against the terminal this command names, if this principal may have it.
    ///
    /// "No such terminal" for both the missing case and the not-yours case: a caller that can tell
    /// them apart can enumerate other principals' terminals by id.
    fn with_terminal<T>(
        &self,
        principal: &str,
        terminal_id: &str,
        ctx: &Arc<ReplyContext>,
        f: impl FnOnce(&Terminal) -> T,
    ) -> Option<T> {
        let state = self.inner.lock();
        match state.terminals.get(terminal_id) {
            Some(terminal) if owns_terminal(principal, &terminal.owner_user_id) => {
                let out = f(terminal);
                drop(state);
                Some(out)
            }
            _ => {
                drop(state);
                reply_error(
                    ctx,
                    ShellDenialReason::NotOwner.message(),
                    None,
                    Some(terminal_id),
                );
                None
            }
        }
    }

    /// Which cap, if any, this open would breach. Counted, not estimated.
    fn limit_refusal(
        &self,
        state: &mut State,
        principal: &str,
        project_id: Option<&str>,
    ) -> Option<String> {
        let limits = self.inner.limits;
        let cutoff = (self.inner.now_ms)() - limits.open_window_ms;
        let recent = state.opens.entry(principal.to_string()).or_default();
        recent.retain(|at| *at > cutoff);
        if recent.len() >= limits.open_burst {
            return Some(format!(
                "too many terminals opened just now; wait a moment (limit {} per {}s)",
                limits.open_burst,
                (limits.open_window_ms as f64 / 1000.0).round() as i64
            ));
        }
        if state.terminals.len() + state.opening.len() >= limits.global {
            return Some(format!(
                "this daemon is already running {} terminals, which is its limit",
                limits.global
            ));
        }
        // Live terminals and in-flight reservations, counted the same. A cap that ignored the
        // second would be a cap on how many terminals have *finished* opening.
        let counted = state
            .terminals
            .values()
            .map(|t| (&t.owner_user_id, t.project_id.as_deref()))
            .chain(
                state
                    .opening
                    .values()
                    .map(|r| (&r.owner_user_id, r.project_id.as_deref())),
            );
        let mut mine = 0usize;
        let mut in_project = 0usize;
        for (owner, project) in counted {
            if owner == principal {
                mine += 1;
            }
            // **Across principals**, unlike the per-principal count above. §5 asks for a
            // per-*project* cap, and one that stopped at the caller's own terminals would be a
            // second per-principal cap wearing a project's name: two principals sharing this
            // machine could open twice the stated number in one checkout, which is the number a
            // user reads as the limit.
            if project_id.is_some() && project == project_id {
                in_project += 1;
            }
        }
        if mine >= limits.per_principal {
            return Some(format!(
                "you already have {} terminals open, which is the limit",
                limits.per_principal
            ));
        }
        if project_id.is_some() && in_project >= limits.per_project {
            return Some(format!(
                "this project already has {} terminals open, which is the limit",
                limits.per_project
            ));
        }
        None
    }
}

/// End a terminal: kill the tree, clear the ring, tell the viewers, forget it.
///
/// One path for every way a terminal ends — an explicit close, the shell exiting on its own, a
/// revocation, the daemon stopping — because §5 requires that natural exit reaps the same way an
/// explicit close does, and two paths would eventually disagree about which of these five steps
/// they perform.
///
/// Idempotency is structural rather than a flag: the terminal is *removed from the map* under the
/// lock, so a second caller finds nothing and returns. A `closing` boolean would leave a window in
/// which two threads both see `false`.
fn retire(
    inner: &Arc<Inner>,
    terminal_id: &str,
    reason: ShellClosedReason,
    exit_code: Option<i64>,
) {
    let Some(terminal) = inner.lock().terminals.remove(terminal_id) else {
        return;
    };
    /*
     * **`dispose` first, and the order is load-bearing.**
     *
     * `dispose` flushes the batch the coalescing window is holding, and for a shell that batch is
     * usually the most important output there is — the last line of the command that just ended.
     * The flush goes to the *byte path's* subscribers; `shell.closed` goes to this manager's
     * viewers, which is a different list, so the two do not have to be interleaved.
     *
     * Doing it the other way round looks equivalent and is not: a client is entitled to tear its
     * panel down the instant it sees `shell.closed`, so bytes that arrive afterwards land on a view
     * that has gone.
     */
    terminal.bytes.dispose();
    // §7: cleared on close. The byte path is going away, but the ring it holds is the retained
    // output, and "nobody has a handle to it" is a statement about this process's object graph
    // rather than about what is in its heap.
    terminal.bytes.clear_ring();
    broadcast_to_owner(
        inner,
        &terminal.owner_user_id,
        &DaemonEvent::ShellClosed(ShellClosed {
            r#type: ShellClosed::TYPE.to_string(),
            terminal_id: terminal_id.to_string(),
            reason,
            exit_code,
        }),
    );
    // Forced when the daemon itself is going away: the graceful path escalates on a *timer*, and a
    // process about to exit cannot promise to still be here when it fires.
    terminal
        .process
        .close(reason == ShellClosedReason::DaemonStopping);
    if let Some(registry) = &inner.registry {
        registry.remove(terminal_id);
    }
    if let Some(sink) = &inner.on_retired {
        sink(RetiredTerminal {
            terminal_id: terminal_id.to_string(),
            reason,
            retained_bytes: terminal.bytes.retained_bytes(),
        });
    }
}

/// Send an event about one terminal to the connections entitled to it — **and re-check, every
/// time**.
///
/// §4 puts broadcast selection inside the authorization boundary. Caching the answer from attach
/// time would mean a principal whose role was withdrawn keeps receiving output until it happens to
/// send another command, which is not a boundary but a delay.
///
/// The viewer list and the terminal's owner are read under the lock and the sends happen outside
/// it, because `role_for` is caller-supplied code: a resolver that consulted the manager would
/// deadlock on a lock held across the fan-out.
fn broadcast_from(inner: &Arc<Inner>, terminal_id: &str, event: &DaemonEvent) {
    let owner = inner
        .lock()
        .terminals
        .get(terminal_id)
        .map(|t| t.owner_user_id.clone());
    // A terminal that is no longer in the map has nobody this event could honestly be addressed to.
    // `retire` does not come through here for exactly that reason: it removes the terminal first
    // and then calls [`broadcast_to_owner`] with the owner it took out of the map.
    let Some(owner) = owner else { return };
    broadcast_to_owner(inner, &owner, event);
}

/// The fan-out itself, given the principal the event belongs to.
///
/// Split from [`broadcast_from`] because `retire` must be able to deliver a `shell.closed` for a
/// terminal it has *already* removed — and the alternative, broadcasting a closure to every
/// authorized viewer, would tell one owner that another owner's terminal had ended, which is the
/// enumeration oracle §4 forbids.
fn broadcast_to_owner(inner: &Arc<Inner>, owner: &str, event: &DaemonEvent) {
    let viewers: Vec<Arc<ReplyContext>> = inner.lock().viewers.values().cloned().collect();
    let deps = inner.auth_deps();
    for viewer in viewers {
        let decision = authorize_shell(&requester_of(&viewer), &deps);
        let Some(principal) = decision.principal() else {
            continue;
        };
        if owns_terminal(principal, owner) {
            viewer.reply(event);
        }
    }
}

fn broadcast_writer(inner: &Arc<Inner>, terminal_id: &str) {
    let (owner, controller, viewers) = {
        let state = inner.lock();
        let Some(terminal) = state.terminals.get(terminal_id) else {
            return;
        };
        (
            terminal.owner_user_id.clone(),
            terminal.controller.clone(),
            state
                .viewers
                .values()
                .cloned()
                .collect::<Vec<Arc<ReplyContext>>>(),
        )
    };
    let deps = inner.auth_deps();
    for viewer in viewers {
        let decision = authorize_shell(&requester_of(&viewer), &deps);
        let Some(principal) = decision.principal() else {
            continue;
        };
        if !owns_terminal(principal, &owner) {
            continue;
        }
        viewer.reply(&writer_event(
            terminal_id,
            controller.as_deref() == Some(viewer.connection_id()),
        ));
    }
}

/// A subscription that re-asks whether it is still allowed, on every frame.
///
/// **Re-checked per frame, not once at attach.** The subscriber map inside a byte path is a plain
/// fan-out — it has no idea what authorization is, which is correct for a component that also
/// serves agent bindings. So the check is applied at the boundary between the two: a subscription
/// established when this caller was authorized keeps delivering bytes for as long as the socket
/// lives, and §4 puts output delivery *inside* the boundary. Without this, withdrawing a role would
/// stop new commands and leave the byte stream running, which is a delay rather than a revocation.
struct AuthorizedSink {
    deps: ShellAuthorizerDeps,
    ctx: Arc<ReplyContext>,
    owner: String,
    raw: bool,
    bytes: Weak<dyn ShellBytes>,
    connection_id: String,
}

impl AuthorizedSink {
    fn still_allowed(&self) -> bool {
        let decision = authorize_shell(&requester_of(&self.ctx), &self.deps);
        if decision
            .principal()
            .is_some_and(|p| owns_terminal(p, &self.owner))
        {
            return true;
        }
        if let Some(bytes) = self.bytes.upgrade() {
            bytes.detach(&self.connection_id);
        }
        false
    }
}

impl ShellSink for AuthorizedSink {
    fn send(&self, event: &DaemonEvent) {
        if self.still_allowed() {
            self.ctx.reply(event);
        }
    }

    /// The three-part negotiation `attach` already computed, made *askable* by the byte path.
    ///
    /// Answered from the stored decision rather than re-derived: `raw` is `wants_binary &&
    /// ctx.raw_binary()`, and the client's `wants_binary` is not recoverable from the reply channel.
    /// Deliberately **not** re-checked for authorization — that is [`Self::send_binary`]'s job on
    /// every frame, and folding it in here would make a revoked principal look like a text viewer
    /// and start base64ing frames at it instead of stopping.
    fn accepts_binary(&self) -> bool {
        self.raw
    }

    fn send_binary(&self, header: &cadre_protocol::generated::BinaryFrameHeader, payload: &[u8]) {
        if self.raw && self.still_allowed() {
            self.ctx.reply_binary(header, payload);
        }
    }

    fn buffered_bytes(&self) -> Option<u64> {
        self.ctx.buffered_bytes()
    }
}

/// Who holds the keyboard, from one connection's point of view.
enum Keyboard {
    Held,
    HeldByAnother,
    Unheld,
}

impl Keyboard {
    fn message(&self) -> &'static str {
        match self {
            // Unreachable by construction — every caller matches `Held` first — but a `_ => ""`
            // here would be a refusal with no text if that ever stopped being true.
            Self::Held => "this view holds this terminal's keyboard",
            Self::HeldByAnother => {
                "another view holds this terminal's keyboard; claim it to take over"
            }
            Self::Unheld => "no view holds this terminal's keyboard; claim it first",
        }
    }
}

/// A shell's writer arbitration is its own (§6). It must never fall back to the agent turn lease: a
/// shell renewing that lease would mark a conversation active that nobody touched, and would block
/// the people who are allowed to write to the agent.
fn keyboard_state(terminal: &Terminal, connection_id: &str) -> Keyboard {
    match terminal.controller.as_deref() {
        Some(held) if held == connection_id => Keyboard::Held,
        Some(_) => Keyboard::HeldByAnother,
        None => Keyboard::Unheld,
    }
}

fn info_for(terminal: &Terminal, connection_id: &str) -> ShellInfo {
    ShellInfo {
        terminal_id: terminal.terminal_id.clone(),
        cwd: terminal.cwd.clone(),
        project_id: terminal.project_id.clone(),
        cols: i64::from(terminal.bytes.cols()),
        rows: i64::from(terminal.bytes.rows()),
        shell: terminal.shell.clone(),
        created_at: terminal.created_at.clone(),
        controlling: terminal.controller.as_deref() == Some(connection_id),
    }
}

fn writer_event(terminal_id: &str, controlling: bool) -> DaemonEvent {
    DaemonEvent::ShellWriter(ShellWriter {
        r#type: ShellWriter::TYPE.to_string(),
        terminal_id: terminal_id.to_string(),
        controlling,
    })
}

fn reply_error(
    ctx: &Arc<ReplyContext>,
    message: &str,
    request_id: Option<&str>,
    terminal_id: Option<&str>,
) {
    ctx.reply(&DaemonEvent::ShellError(ShellError {
        r#type: ShellError::TYPE.to_string(),
        request_id: request_id.map(str::to_string),
        terminal_id: terminal_id.map(str::to_string),
        message: message.to_string(),
    }));
}

/// The requester view of a live connection.
///
/// Read from the context every time rather than snapshotted: see the module header's second
/// deliberate divergence.
fn requester_of(ctx: &Arc<ReplyContext>) -> ShellRequester {
    ShellRequester {
        connection_id: ctx.connection_id().to_string(),
        identity: ctx.identity(),
        local: ctx.local(),
    }
}

/// The schema bounds geometry to 1..=1000; the generated Rust types carry a bare `i64`. Clamping
/// rather than refusing, because this is not a security decision — a byte path allocates a screen
/// buffer from these, and the bound is what stops that allocation being caller-chosen.
fn clamp_geometry(value: Option<i64>, default: u16, max: i64) -> u16 {
    let Some(value) = value else { return default };
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    {
        value.clamp(1, max) as u16
    }
}
