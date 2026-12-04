//! Explicit, deduplicated reply commands. Uses the shell authorization and byte path; completed
//! runs retain their bounded screen for reconnects. No client-supplied working directory or program.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use cadre_adapter::pty::SpawnShellOptions;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, ReplyCommandError, ReplyCommandInfo, ReplyCommandInfoStatus,
    ReplyCommandRun, ReplyCommandState,
};
use cadre_transport::ReplyContext;

use crate::{
    authorize_shell, RealShellProcess, ShellAuthorizerDeps, ShellBytes, ShellBytesFactory,
    ShellBytesRequest, ShellProcess, ShellProcessRegistry, ShellRequester, ShellSink,
};

pub type ResolveCommandTarget =
    Arc<dyn Fn(&str, &str) -> Result<(String, u64), String> + Send + Sync>;
pub type ReportCommandResult = Arc<
    dyn Fn(ReplyCommandInfo, u64, String, Arc<ReplyContext>, cadre_transport::CallerIdentity)
        + Send
        + Sync,
>;
pub type SpawnCommand = Arc<
    dyn Fn(&SpawnShellOptions, &str) -> Result<Arc<dyn ShellProcess>, std::io::Error> + Send + Sync,
>;

/// Hard lifetime bounds, including idempotency records. Refusing the next run preserves dedupe
/// rather than evicting an ID whose delayed retry could execute the command a second time.
const MAX_RUNS: usize = 128;
const MAX_RUNNING: usize = 4;

struct Run {
    info: ReplyCommandInfo,
    owner: String,
    epoch: u64,
    process: Option<Arc<dyn ShellProcess>>,
    bytes: Option<Arc<dyn ShellBytes>>,
    viewers: BTreeMap<String, Arc<ReplyContext>>,
    origin: Arc<ReplyContext>,
    finished: bool,
    snapshot: Option<DaemonEvent>,
}
#[derive(Default)]
struct State {
    runs: BTreeMap<String, Run>,
    stopped: bool,
    retired_ids: BTreeSet<String>,
    revocation_epoch: u64,
}
struct Inner {
    auth: ShellAuthorizerDeps,
    bytes: ShellBytesFactory,
    resolve: ResolveCommandTarget,
    report: ReportCommandResult,
    spawn: SpawnCommand,
    registry: Arc<ShellProcessRegistry>,
    state: Mutex<State>,
    launch_gate: Mutex<()>,
}
#[derive(Clone)]
pub struct ReplyCommands(Arc<Inner>);

impl ReplyCommands {
    #[must_use]
    pub fn new(
        auth: ShellAuthorizerDeps,
        bytes: ShellBytesFactory,
        resolve: ResolveCommandTarget,
        report: ReportCommandResult,
        registry: Arc<ShellProcessRegistry>,
    ) -> Self {
        Self::with_spawn(
            auth,
            bytes,
            resolve,
            report,
            registry,
            Arc::new(RealShellProcess::spawn_command),
        )
    }
    #[must_use]
    pub fn with_spawn(
        auth: ShellAuthorizerDeps,
        bytes: ShellBytesFactory,
        resolve: ResolveCommandTarget,
        report: ReportCommandResult,
        registry: Arc<ShellProcessRegistry>,
        spawn: SpawnCommand,
    ) -> Self {
        Self(Arc::new(Inner {
            auth,
            bytes,
            resolve,
            report,
            registry,
            spawn,
            state: Mutex::new(State::default()),
            launch_gate: Mutex::new(()),
        }))
    }
    /// Every operation and delivery rechecks both the current connection identity and role.
    fn principal(&self, ctx: &Arc<ReplyContext>) -> Result<String, &'static str> {
        let requester = requester(ctx);
        match authorize_shell(&requester, &self.0.auth) {
            crate::ShellDecision::Allowed { principal } => Ok(principal),
            crate::ShellDecision::Denied { reason } => Err(reason.message()),
        }
    }
    pub fn handle(&self, command: &ClientCommand, ctx: &Arc<ReplyContext>) -> bool {
        let id = match command {
            ClientCommand::ReplyCommandRun(c) => &c.run_id,
            ClientCommand::ReplyCommandAttach(c) => &c.run_id,
            ClientCommand::ReplyCommandStop(c) => &c.run_id,
            ClientCommand::ReplyCommandDetach(c) => &c.run_id,
            ClientCommand::ReplyCommandInput(c) => &c.run_id,
            ClientCommand::ReplyCommandResize(c) => &c.run_id,
            _ => return false,
        };
        let principal = match self.principal(ctx) {
            Ok(p) => p,
            Err(e) => {
                error(ctx, id, e);
                return true;
            }
        };
        match command {
            ClientCommand::ReplyCommandRun(c) => self.run(c, &principal, ctx),
            ClientCommand::ReplyCommandAttach(_) => self.attach(id, &principal, ctx),
            ClientCommand::ReplyCommandStop(_) => self.stop(id, &principal, ctx),
            ClientCommand::ReplyCommandDetach(_) => {
                self.detach(id, &principal, ctx.connection_id())
            }
            ClientCommand::ReplyCommandInput(c) => {
                use base64::Engine as _;
                let data = if c.data_b64.len() <= 65536 {
                    base64::engine::general_purpose::STANDARD
                        .decode(&c.data_b64)
                        .ok()
                } else {
                    None
                };
                if let Some(data) = data {
                    self.with_live_bytes(id, &principal, ctx, |b| b.write(&data));
                } else {
                    error(ctx, id, "invalid terminal input");
                }
            }
            ClientCommand::ReplyCommandResize(c) => {
                if (1..=1000).contains(&c.cols) && (1..=1000).contains(&c.rows) {
                    self.with_live_bytes(id, &principal, ctx, |b| {
                        b.resize(
                            u16::try_from(c.cols).unwrap(),
                            u16::try_from(c.rows).unwrap(),
                        );
                        ctx.reply(&b.snapshot());
                    });
                } else {
                    error(ctx, id, "invalid terminal geometry");
                }
            }
            _ => unreachable!(),
        }
        true
    }
    fn run(&self, command: &ReplyCommandRun, principal: &str, ctx: &Arc<ReplyContext>) {
        let revocation_epoch = self.0.state.lock().unwrap().revocation_epoch;
        // Rust's generated types express shape, not zod's string bounds/patterns.
        if command.run_id.is_empty()
            || command.run_id.len() > 128
            || command.source_id.is_empty()
            || command.source_id.len() > 512
            || command.command.trim().is_empty()
            || command.command.len() > 8192
            || command.command.contains(['\n', '\r', '\0'])
        {
            error(
                ctx,
                &command.run_id,
                "reply commands must be a non-empty single line (at most 8192 bytes)",
            );
            return;
        }
        if self
            .0
            .state
            .lock()
            .unwrap()
            .retired_ids
            .contains(&command.run_id)
        {
            error(ctx, &command.run_id, "run ID was retired by revocation");
            return;
        }
        let exists = self
            .0
            .state
            .lock()
            .unwrap()
            .runs
            .contains_key(&command.run_id);
        if exists {
            let matches = self
                .0
                .state
                .lock()
                .unwrap()
                .runs
                .get(&command.run_id)
                .is_some_and(|r| {
                    r.owner == principal
                        && r.info.session_id == command.session_id
                        && r.info.source_id == command.source_id
                        && r.info.command == command.command
                });
            if matches {
                self.attach(&command.run_id, principal, ctx);
            } else {
                error(ctx, &command.run_id, "run ID is already in use");
            }
            return;
        }
        let target = (self.0.resolve)(&command.session_id, principal);
        let (cwd, epoch) = match target {
            Ok(t) => t,
            Err(e) => {
                error(ctx, &command.run_id, &e);
                return;
            }
        };
        if let Err(e) = crate::check_cwd(cadre_fs::paths::Flavor::host(), &cwd) {
            error(ctx, &command.run_id, &e.message());
            return;
        }
        let terminal_id = format!("reply-{}", uuid::Uuid::new_v4());
        let duplicate = {
            let mut state = self.0.state.lock().unwrap();
            if state.revocation_epoch != revocation_epoch {
                drop(state);
                error(
                    ctx,
                    &command.run_id,
                    "authorization was revoked during target resolution",
                );
                return;
            }
            if let Some(run) = state.runs.get(&command.run_id) {
                if run.owner != principal
                    || run.info.session_id != command.session_id
                    || run.info.source_id != command.source_id
                    || run.info.command != command.command
                {
                    drop(state);
                    error(ctx, &command.run_id, "run ID is already in use");
                    return;
                }
                true
            } else {
                if state.stopped
                    || state.retired_ids.contains(&command.run_id)
                    || state.runs.len() + state.retired_ids.len() >= MAX_RUNS
                {
                    drop(state);
                    error(ctx, &command.run_id, "reply command history is full (128 per daemon lifetime); restart the daemon to clear it");
                    return;
                }
                if state.runs.values().filter(|r| !r.finished).count() >= MAX_RUNNING {
                    drop(state);
                    error(
                        ctx,
                        &command.run_id,
                        "reply command concurrency limit reached (4 running)",
                    );
                    return;
                }
                state.runs.insert(
                    command.run_id.clone(),
                    Run {
                        info: ReplyCommandInfo {
                            run_id: command.run_id.clone(),
                            session_id: command.session_id.clone(),
                            source_id: command.source_id.clone(),
                            terminal_id: terminal_id.clone(),
                            command: command.command.clone(),
                            cwd: cwd.clone(),
                            status: ReplyCommandInfoStatus::Running,
                            exit_code: None,
                        },
                        owner: principal.into(),
                        epoch,
                        process: None,
                        bytes: None,
                        viewers: BTreeMap::new(),
                        origin: Arc::clone(ctx),
                        finished: false,
                        snapshot: None,
                    },
                );
                false
            }
        };
        if duplicate {
            self.attach(&command.run_id, principal, ctx);
            return;
        }
        let options = SpawnShellOptions {
            cwd,
            cols: 100,
            rows: 30,
            shell: None,
            env: None,
        };
        let launch = self.0.launch_gate.lock().unwrap();
        // Resolution can call into another service. Recheck authorization and reservation after
        // that work, immediately before the irreversible process launch.
        if self.principal(ctx).as_deref() != Ok(principal)
            || !self
                .0
                .state
                .lock()
                .unwrap()
                .runs
                .contains_key(&command.run_id)
        {
            drop(launch);
            self.finish(
                &command.run_id,
                -1,
                Some("authorization changed before launch"),
            );
            error(ctx, &command.run_id, "authorization changed before launch");
            return;
        }
        if self
            .0
            .state
            .lock()
            .unwrap()
            .runs
            .get(&command.run_id)
            .is_some_and(|run| run.info.status == ReplyCommandInfoStatus::Stopped)
        {
            drop(launch);
            self.finish(&command.run_id, -1, Some("stopped before launch"));
            return;
        }
        let process = match (self.0.spawn)(&options, &command.command) {
            Ok(p) => p,
            Err(e) => {
                // Keep the failed ID: a retry must never turn a startup failure into an unrequested run.
                drop(launch);
                self.finish(
                    &command.run_id,
                    -1,
                    Some(&format!("could not start reply command: {e}")),
                );
                error(
                    ctx,
                    &command.run_id,
                    &format!("could not start reply command: {e}"),
                );
                return;
            }
        };
        self.0.registry.add(
            &terminal_id,
            process.pid(),
            process.shell(),
            &crate::timestamps::format_reply_started_at(time::UtcDateTime::now()),
        );
        let bytes = (self.0.bytes)(ShellBytesRequest {
            terminal_id: terminal_id.clone(),
            channel: process.channel(),
            on_activity: Arc::new(|_| {}),
        });
        let (stopped, pending_viewers) = {
            let mut state = self.0.state.lock().unwrap();
            let Some(run) = state.runs.get_mut(&command.run_id) else {
                drop(state);
                bytes.dispose();
                bytes.clear_ring();
                process.close(true);
                self.0.registry.remove(&terminal_id);
                return;
            };
            run.process = Some(Arc::clone(&process));
            run.bytes = Some(Arc::clone(&bytes));
            (
                run.info.status == ReplyCommandInfoStatus::Stopped,
                run.viewers.values().cloned().collect::<Vec<_>>(),
            )
        };
        drop(launch);
        self.attach(&command.run_id, principal, ctx);
        for viewer in pending_viewers {
            if viewer.connection_id() != ctx.connection_id() {
                self.attach(&command.run_id, principal, &viewer);
            }
        }
        // Initial state + subscription precede the exit callback, including a replayed fast exit.
        let weak = Arc::downgrade(&self.0);
        let id = command.run_id.clone();
        process.on_exit(Box::new(move |code| {
            if let Some(inner) = weak.upgrade() {
                Self(inner).finish(&id, code, None);
            }
        }));
        if stopped || self.principal(ctx).as_deref() != Ok(principal) {
            self.stop(&command.run_id, principal, ctx);
        }
    }
    fn attach(&self, id: &str, principal: &str, ctx: &Arc<ReplyContext>) {
        let result = {
            let mut state = self.0.state.lock().unwrap();
            state
                .runs
                .get_mut(id)
                .filter(|r| r.owner == principal)
                .map(|r| {
                    r.viewers
                        .insert(ctx.connection_id().into(), Arc::clone(ctx));
                    (r.info.clone(), r.bytes.clone(), r.snapshot.clone())
                })
        };
        let Some((info, bytes, snapshot)) = result else {
            error(ctx, id, "no such reply command");
            return;
        };
        self.deliver(principal, &[Arc::clone(ctx)], &state_event(info));
        if let Some(snapshot) = snapshot {
            self.deliver(principal, &[Arc::clone(ctx)], &snapshot);
        } else if let Some(bytes) = bytes {
            bytes.attach(
                ctx.connection_id(),
                Arc::new(AuthorizedSink {
                    manager: Arc::downgrade(&self.0),
                    owner: principal.into(),
                    ctx: Arc::clone(ctx),
                    bytes: Arc::downgrade(&bytes),
                }),
            );
        }
    }
    fn with_live_bytes(
        &self,
        id: &str,
        principal: &str,
        ctx: &Arc<ReplyContext>,
        action: impl FnOnce(&Arc<dyn ShellBytes>),
    ) {
        let bytes = self
            .0
            .state
            .lock()
            .unwrap()
            .runs
            .get(id)
            .filter(|r| {
                r.owner == principal
                    && !r.finished
                    && r.info.status == ReplyCommandInfoStatus::Running
            })
            .and_then(|r| r.bytes.clone());
        if let Some(bytes) = bytes {
            action(&bytes);
        } else {
            error(ctx, id, "no running reply command");
        }
    }
    fn detach(&self, id: &str, principal: &str, connection: &str) {
        let bytes = {
            let mut state = self.0.state.lock().unwrap();
            state
                .runs
                .get_mut(id)
                .filter(|r| r.owner == principal)
                .and_then(|r| {
                    r.viewers.remove(connection);
                    r.bytes.clone()
                })
        };
        if let Some(bytes) = bytes {
            bytes.detach(connection);
        }
    }
    fn stop(&self, id: &str, principal: &str, ctx: &Arc<ReplyContext>) {
        let found = {
            let mut state = self.0.state.lock().unwrap();
            state
                .runs
                .get_mut(id)
                .filter(|r| r.owner == principal)
                .map(|r| {
                    if !r.finished {
                        r.info.status = ReplyCommandInfoStatus::Stopped;
                    }
                })
                .is_some()
        };
        if !found {
            error(ctx, id, "no such reply command");
            return;
        }
        // Mark cancellation before waiting for another launch. A launch already in progress must
        // publish its process handle before Stop can acknowledge that it has signalled the process.
        let launch = self.0.launch_gate.lock().unwrap();
        let result = {
            let state = self.0.state.lock().unwrap();
            state
                .runs
                .get(id)
                .filter(|r| r.owner == principal)
                .map(|r| {
                    (
                        r.info.clone(),
                        r.process.clone(),
                        r.viewers.values().cloned().collect::<Vec<_>>(),
                    )
                })
        };
        let Some((info, process, viewers)) = result else {
            drop(launch);
            error(ctx, id, "no such reply command");
            return;
        };
        if info.status == ReplyCommandInfoStatus::Stopped {
            if let Some(p) = process {
                p.close(false);
            }
        }
        drop(launch);
        self.deliver(principal, &viewers, &state_event(info));
    }
    fn finish(&self, id: &str, code: i32, failure: Option<&str>) {
        let result = {
            let mut state = self.0.state.lock().unwrap();
            state.runs.get_mut(id).filter(|r| !r.finished).map(|r| {
                r.finished = true;
                let report = r.info.status != ReplyCommandInfoStatus::Stopped && failure.is_none();
                if report {
                    r.info.status = ReplyCommandInfoStatus::Exited;
                }
                if failure.is_some() {
                    r.info.status = ReplyCommandInfoStatus::Stopped;
                }
                r.info.exit_code = Some(i64::from(code));
                (
                    r.info.clone(),
                    r.owner.clone(),
                    r.epoch,
                    r.process.clone(),
                    r.bytes.clone(),
                    r.viewers.values().cloned().collect::<Vec<_>>(),
                    Arc::clone(&r.origin),
                    report,
                )
            })
        };
        let Some((info, owner, epoch, process, bytes, viewers, origin, report)) = result else {
            return;
        };
        // dispose flushes the byte window before completion; retain its bounded screen for reattach.
        let output = bytes
            .as_ref()
            .map(|b| {
                b.dispose();
                let snapshot = b.snapshot();
                if let Some(run) = self.0.state.lock().unwrap().runs.get_mut(id) {
                    run.snapshot = Some(snapshot.clone());
                }
                match snapshot {
                    DaemonEvent::ShellSnapshot(s) => {
                        use base64::Engine as _;
                        String::from_utf8_lossy(
                            &base64::engine::general_purpose::STANDARD
                                .decode(s.data_b64)
                                .unwrap_or_default(),
                        )
                        .into_owned()
                    }
                    _ => String::new(),
                }
            })
            .unwrap_or_default();
        if let Some(process) = process {
            process.close(true);
        }
        self.0.registry.remove(&info.terminal_id);
        let (viewers, snapshot) = self
            .0
            .state
            .lock()
            .unwrap()
            .runs
            .get(id)
            .map(|r| {
                (
                    r.viewers.values().cloned().collect::<Vec<_>>(),
                    r.snapshot.clone(),
                )
            })
            .unwrap_or((viewers, None));
        if let Some(snapshot) = snapshot {
            self.deliver(&owner, &viewers, &snapshot);
        }
        self.deliver(&owner, &viewers, &state_event(info.clone()));
        if !report {
            return;
        }
        let _report = self.0.launch_gate.lock().unwrap();
        let retained = self.0.state.lock().unwrap().runs.contains_key(id);
        if report && retained && self.principal(&origin).as_deref() == Ok(&owner) {
            // Freeze the verified owner's identity before the asynchronous reporter can run.
            // A later hello on this connection must not attribute the result to another user.
            if let Some(identity) = origin
                .identity()
                .filter(|identity| identity.user_id == owner)
            {
                (self.0.report)(info, epoch, output, origin, identity);
            }
        }
    }
    fn deliver(&self, owner: &str, viewers: &[Arc<ReplyContext>], event: &DaemonEvent) {
        for ctx in viewers {
            if self.principal(ctx).as_deref() == Ok(owner) {
                ctx.reply(event);
            }
        }
    }
    pub fn on_disconnect(&self, connection: &str) {
        let bytes = {
            let mut state = self.0.state.lock().unwrap();
            state
                .runs
                .values_mut()
                .filter_map(|r| {
                    r.viewers.remove(connection);
                    r.bytes.clone()
                })
                .collect::<Vec<_>>()
        };
        for b in bytes {
            b.detach(connection);
        }
    }
    pub fn revoke(&self, owner: &str) {
        self.remove_matching(Some(owner));
    }
    pub fn stop_all(&self) {
        self.remove_matching(None);
    }
    fn remove_matching(&self, owner: Option<&str>) {
        let _launch = self.0.launch_gate.lock().unwrap();
        let removed = {
            let mut state = self.0.state.lock().unwrap();
            state.revocation_epoch = state.revocation_epoch.wrapping_add(1);
            if owner.is_none() {
                state.stopped = true;
            }
            let ids = state
                .runs
                .iter()
                .filter(|(_, r)| owner.is_none_or(|o| r.owner == o))
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            if owner.is_some() {
                state.retired_ids.extend(ids.iter().cloned());
            }
            ids.into_iter()
                .filter_map(|id| state.runs.remove(&id))
                .collect::<Vec<_>>()
        };
        for r in removed {
            if let Some(b) = r.bytes {
                b.dispose();
                b.clear_ring();
            }
            if let Some(p) = r.process {
                p.close(true);
            }
            self.0.registry.remove(&r.info.terminal_id);
        }
    }
}
struct AuthorizedSink {
    manager: std::sync::Weak<Inner>,
    owner: String,
    ctx: Arc<ReplyContext>,
    bytes: std::sync::Weak<dyn ShellBytes>,
}
impl ShellSink for AuthorizedSink {
    fn send(&self, event: &DaemonEvent) {
        if let Some(inner) = self.manager.upgrade() {
            if ReplyCommands(inner).principal(&self.ctx).as_deref() == Ok(&self.owner) {
                self.ctx.reply(event);
            } else if let Some(bytes) = self.bytes.upgrade() {
                bytes.detach(self.ctx.connection_id());
            }
        }
    }
    fn buffered_bytes(&self) -> Option<u64> {
        self.ctx.buffered_bytes()
    }
}
fn requester(ctx: &Arc<ReplyContext>) -> ShellRequester {
    ShellRequester {
        connection_id: ctx.connection_id().into(),
        identity: ctx.identity(),
        local: ctx.local(),
    }
}
fn error(ctx: &Arc<ReplyContext>, id: &str, message: &str) {
    ctx.reply(&DaemonEvent::ReplyCommandError(ReplyCommandError {
        r#type: ReplyCommandError::TYPE.into(),
        run_id: id.into(),
        message: message.into(),
    }));
}
fn state_event(run: ReplyCommandInfo) -> DaemonEvent {
    DaemonEvent::ReplyCommandState(ReplyCommandState {
        r#type: ReplyCommandState::TYPE.into(),
        run,
    })
}

#[cfg(test)]
#[path = "reply_commands_tests.rs"]
mod tests;
