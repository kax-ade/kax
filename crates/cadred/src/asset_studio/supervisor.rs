//! The Node child that runs a plugin's service, and its lifecycle.
//!
//! One child per plugin per daemon, started on the first call and stopped after five idle minutes.
//! Calls are serialised over its stdin/stdout frame (`cadre_plugin_ipc`); a malformed or missing
//! answer kills the run and the next call starts a fresh one. `disable` kills the child
//! immediately — even under an in-flight call — and bumps a generation every admitted call is
//! checked against, so a call authorised before the disable is refused after it.
//!
//! The child runs from the package directory the roster holds for the plugin, located at every
//! spawn through a [`ServiceLocator`]. Where packages come from is not this module's question:
//! the bundled-root walk-up lives in `crate::plugins::packages::PackageRoots::discover`.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use super::activity::Activity;
use cadre_plugin_ipc::{read_frame, write_frame, Frame, ServiceRequest, ServiceResponse};
use std::time::Instant;
use tokio::process::{Child, ChildStdin, ChildStdout};

use super::{StudioError, StudioResult};

pub const IDLE_SHUTDOWN_MS: u64 = 5 * 60 * 1000;
pub const REQUEST_TIMEOUT_MS: u64 = 120_000;

/// The child inherits what an OS needs to run a program and nothing else — no provider secrets.
const ALLOWED_ENV_NAMES: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "TEMP",
    "TMP",
    "TMPDIR",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "LANG",
    "LC_ALL",
];

#[must_use]
pub fn filtered_service_env(
    source: impl IntoIterator<Item = (String, String)>,
) -> Vec<(String, String)> {
    source
        .into_iter()
        .filter(|(name, _)| {
            ALLOWED_ENV_NAMES
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(name))
        })
        .collect()
}

pub trait Launcher: Send + Sync {
    fn spawn(&self) -> std::io::Result<Child>;
}

/// Which Node to run, asked at every spawn. `Err` is the sentence the person sees.
pub type NodeResolver = Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

/// Where the service runs, asked at every spawn: the roster's answer for one plugin id, `None`
/// when the roster no longer holds a package with a service entry.
pub type ServiceLocator =
    Arc<dyn Fn() -> Option<crate::plugins::packages::ServiceEntry> + Send + Sync>;

/// `node <entry>` in the package's service directory: the Node the runtime store resolves
/// (`crate::node_runtime`), and the service the roster locates (`crate::plugins::packages`).
///
/// Nothing here knows where packages live. Finding the bundled root -- the environment, the
/// resources beside the binary, the checkout -- is `PackageRoots::discover`'s, and the launcher
/// only asks its locator, so a package installed or removed after the daemon started is what the
/// next spawn runs, or refuses.
#[derive(Clone)]
pub struct NodeLauncher {
    node: NodeResolver,
    /// Only ever read into a sentence: the roster is asked through `locate`, never by id here.
    plugin_id: String,
    locate: ServiceLocator,
}

impl std::fmt::Debug for NodeLauncher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NodeLauncher")
            .field("plugin_id", &self.plugin_id)
            .finish_non_exhaustive()
    }
}

impl NodeLauncher {
    /// The production launcher: Node from the runtime store, the service from the roster.
    #[must_use]
    pub fn new(
        node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>,
        plugin_id: impl Into<String>,
        locate: ServiceLocator,
    ) -> Self {
        Self::with_locator(
            Arc::new(move || {
                node_runtime
                    .resolve()
                    .node
                    .map(|located| located.path)
                    .ok_or_else(|| crate::node_runtime::NOT_FOUND_MESSAGE.to_string())
            }),
            plugin_id,
            locate,
        )
    }

    #[must_use]
    pub fn with_locator(
        node: NodeResolver,
        plugin_id: impl Into<String>,
        locate: ServiceLocator,
    ) -> Self {
        Self {
            node,
            plugin_id: plugin_id.into(),
            locate,
        }
    }

    /// What this spawn would run: the locator's answer, refused when there is none or the script
    /// is not there, with both paths made absolute.
    ///
    /// Absolute because the child starts in `cwd`, and Node resolves a relative script against
    /// *that* -- so a relative `CADRE_PLUGIN_ROOT`, meaningful from where the daemon was started,
    /// would name a file the child cannot see. Located per spawn, not per launcher: an install that
    /// replaced the package is what the next call runs, and a package that was removed is refused
    /// rather than run from a directory that is gone.
    pub(crate) fn located(&self) -> std::io::Result<crate::plugins::packages::ServiceEntry> {
        let entry = (self.locate)().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!(
                    "no package on this machine provides {}'s service",
                    self.plugin_id
                ),
            )
        })?;
        let script = std::path::absolute(&entry.script)?;
        if !script.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("the plugin service is missing: {}", script.display()),
            ));
        }
        Ok(crate::plugins::packages::ServiceEntry {
            script,
            cwd: std::path::absolute(&entry.cwd)?,
        })
    }
}

impl Launcher for NodeLauncher {
    fn spawn(&self) -> std::io::Result<Child> {
        let entry = self.located()?;
        // Resolved per spawn, not per launcher: a Node chosen or downloaded in Settings has to
        // take effect on the next call, and the store's cache makes the ask cheap.
        let node = (self.node)()
            .map_err(|reason| std::io::Error::new(std::io::ErrorKind::NotFound, reason))?;
        let mut command = cadre_process::tokio_command(&node);
        // CREATE_NO_WINDOW: tokio's `Command` has its own `creation_flags`, so no std trait is needed.
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        command
            .env_clear()
            .envs(filtered_service_env(std::env::vars()));
        // Detached plugin runners use this exact native executable as their sleep-hold owner.
        // These host-owned values are set after the filtered inherited environment, so stale
        // caller overrides cannot nominate another helper or defeat the daemon's opt-out.
        command.env("CADRE_PLUGIN_JOB_HELPER", std::env::current_exe()?);
        if std::env::var("CADRE_KEEP_AWAKE").as_deref() == Ok("0") {
            command.env("CADRE_KEEP_AWAKE", "0");
        }
        command
            .arg(&entry.script)
            .current_dir(&entry.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
    }
}

#[derive(Debug)]
pub struct ServiceReply {
    pub value: serde_json::Value,
    pub blob: Vec<u8>,
    /// Which run answered. Download capabilities are bound to it.
    pub epoch: u64,
}

struct Run {
    stdin: ChildStdin,
    replies: tokio::sync::mpsc::Receiver<std::io::Result<Frame>>,
    reader: tokio::task::JoinHandle<()>,
    next_id: u64,
    epoch: u64,
}

impl Drop for Run {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

struct State {
    run: tokio::sync::Mutex<Option<Run>>,
    /// Held apart from `run` so `disable` can kill under an in-flight call.
    child: std::sync::Mutex<Option<Child>>,
    enabled: AtomicBool,
    generation: AtomicU64,
    epoch: AtomicU64,
    last_used_ms: AtomicU64,
    activity: std::sync::Mutex<Activity>,
}

pub struct Supervisor {
    state: Arc<State>,
    launcher: Arc<dyn Launcher>,
}

impl std::fmt::Debug for Supervisor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Supervisor")
            .field("epoch", &self.epoch())
            .finish_non_exhaustive()
    }
}

impl Supervisor {
    #[must_use]
    pub fn new(launcher: Arc<dyn Launcher>) -> Self {
        Self {
            launcher,
            state: Arc::new(State {
                run: tokio::sync::Mutex::new(None),
                child: std::sync::Mutex::new(None),
                enabled: AtomicBool::new(true),
                generation: AtomicU64::new(0),
                epoch: AtomicU64::new(0),
                last_used_ms: AtomicU64::new(0),
                activity: std::sync::Mutex::new(Activity::default()),
            }),
        }
    }

    /// Bumped by every `disable`. A call carries the value it was admitted under.
    #[must_use]
    pub fn generation(&self) -> u64 {
        self.state.generation.load(Ordering::SeqCst)
    }

    /// The run live now (0 before the first). A download token minted under another is refused.
    #[must_use]
    pub fn epoch(&self) -> u64 {
        self.state.epoch.load(Ordering::SeqCst)
    }

    pub fn enable(&self) {
        self.state.enabled.store(true, Ordering::SeqCst);
    }

    /// Refuse every call from now on, including the one in flight, and stop the child.
    pub fn disable(&self) {
        self.state.enabled.store(false, Ordering::SeqCst);
        self.state.generation.fetch_add(1, Ordering::SeqCst);
        self.kill_child();
        if let Ok(mut slot) = self.state.run.try_lock() {
            *slot = None;
        }
    }

    /// This is sampled by the process-owned power monitor even after every UI disconnects.
    pub fn has_active_work(&self) -> bool {
        let mut child = self
            .state
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let live = child
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)));
        let mut activity = self.state.activity.lock().unwrap();
        if !live {
            activity.end(self.epoch());
        }
        let (active, warning) = activity.sample(Instant::now());
        if let Some(warning) = warning {
            eprintln!("[cadre] plugin {warning}; sleep prevention released for background work; check the plugin (work is not retried or cancelled)");
        }
        active
    }

    fn kill_child(&self) {
        let mut child = self
            .state
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(mut child) = child.take() {
            let _ = child.start_kill();
        }
        self.state.activity.lock().unwrap().end(self.epoch());
    }

    /// One request, serialised with every other. Starts the child if none is running.
    // Every argument is a distinct field of the one IPC request; bundling them into a struct
    // would only rename the call site.
    #[allow(clippy::too_many_arguments)]
    pub async fn call(
        &self,
        generation: u64,
        op: &str,
        workspace: &str,
        can_write: bool,
        body: serde_json::Value,
        secret: Option<String>,
        blob: Vec<u8>,
    ) -> StudioResult<ServiceReply> {
        self.call_cancellable(
            generation, op, workspace, can_write, body, secret, blob, None,
        )
        .await
    }

    /// [`Self::call`], stoppable: when `cancel` is notified while the answer is awaited, a cancel
    /// frame (`{ cancel: <id> }`) goes to the child on the stdin this call already holds, and the
    /// call goes on reading **that request's one answer** -- `CANCELLED`, or the result if it won
    /// the race. Reading on rather than abandoning the read is what keeps the pipe in step: a frame
    /// left half-read would be the next call's answer. Only for a service whose manifest declares
    /// `cancellable`; an older helper answers an unknown frame with a stray reply.
    #[allow(clippy::too_many_arguments)]
    pub async fn call_cancellable(
        &self,
        generation: u64,
        op: &str,
        workspace: &str,
        can_write: bool,
        body: serde_json::Value,
        secret: Option<String>,
        blob: Vec<u8>,
        cancel: Option<Arc<tokio::sync::Notify>>,
    ) -> StudioResult<ServiceReply> {
        if !self.admits(generation) {
            return Err(disabled());
        }
        let mut slot = self.state.run.lock().await;
        if !self.admits(generation) {
            return Err(disabled());
        }
        if slot.is_none() {
            let mut child = self
                .launcher
                .spawn()
                .map_err(|error| unavailable(&error.to_string()))?;
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| unavailable("stdin was not piped"))?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| unavailable("stdout was not piped"))?;
            let epoch = {
                // Replacement and epoch publication share the child lock with every kill path.
                // An old reader cannot nominate the replacement while its old epoch is current.
                let mut owned = self
                    .state
                    .child
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let epoch = self.state.epoch.fetch_add(1, Ordering::SeqCst) + 1;
                *owned = Some(child);
                self.state.activity.lock().unwrap().start(epoch);
                epoch
            };
            let (sender, replies) = tokio::sync::mpsc::channel(1);
            let weak = Arc::downgrade(&self.state);
            let reader = tokio::spawn(read_service(stdout, sender, weak, epoch));
            *slot = Some(Run {
                stdin,
                replies,
                reader,
                next_id: 1,
                epoch,
            });
        }
        let run = slot.as_mut().expect("run installed");
        let id = run.next_id;
        run.next_id += 1;
        let epoch = run.epoch;
        let mut request =
            ServiceRequest::new(id, op, workspace, can_write, body).with_secret(secret);
        request.activity_protocol = Some(1);
        let frame = Frame::encode(&request, blob)
            .map_err(|error| StudioError::new("REQUEST_TOO_LARGE", error.to_string()))?;
        let mut activity_call = ActivityCall::new(Arc::clone(&self.state), epoch);
        let exchanged = tokio::time::timeout(
            std::time::Duration::from_millis(REQUEST_TIMEOUT_MS),
            async {
                write_frame(&mut run.stdin, &frame).await?;
                let Some(cancel) = cancel else {
                    return receive_reply(&mut run.replies).await;
                };
                let reading = receive_reply(&mut run.replies);
                tokio::pin!(reading);
                tokio::select! {
                    answer = &mut reading => answer,
                    () = cancel.notified() => {
                        let stop = Frame::encode(&serde_json::json!({ "cancel": id }), Vec::new())?;
                        write_frame(&mut run.stdin, &stop).await?;
                        reading.await
                    }
                }
            },
        )
        .await;
        activity_call.completed = true;
        self.state.last_used_ms.store(now_ms(), Ordering::SeqCst);
        let reply = match exchanged {
            Ok(Ok(Some(frame))) => match frame.decode::<ServiceResponse>() {
                Err(error) => {
                    return self.fail_run(&mut slot, &format!("malformed answer: {error}"))
                }
                Ok(response) if response.id != id => {
                    return self.fail_run(&mut slot, "the service answered a different request")
                }
                Ok(response) => match response.into_result() {
                    Ok(value) => ServiceReply {
                        value,
                        blob: frame.blob,
                        epoch,
                    },
                    Err(error) => return Err(error.into()),
                },
            },
            Ok(Ok(None)) => return self.fail_run(&mut slot, "the service exited before answering"),
            Ok(Err(error)) => return self.fail_run(&mut slot, &error.to_string()),
            Err(_) => return self.fail_run(&mut slot, "the service did not answer in time"),
        };
        if !self.admits(generation) {
            return Err(disabled());
        }
        Ok(reply)
    }

    /// Stop a child nobody has used for [`IDLE_SHUTDOWN_MS`]. Returns whether one was stopped.
    ///
    /// The idle test is taken twice: once before waiting for the lock, so a busy child costs the
    /// sweeper nothing, and again **after** acquiring it, because a call that held the lock in
    /// between used the child and minted download tokens against its epoch. Killing it then would
    /// invalidate every one of them on the next redeem (`router.rs` refuses an epoch that is not the
    /// live one), for a child that was idle only when the sweeper first looked.
    pub async fn stop_if_idle(&self) -> bool {
        if !self.idle() {
            return false;
        }
        let mut slot = self.state.run.lock().await;
        if !self.idle() {
            return false;
        }
        if slot.take().is_some() {
            self.kill_child();
            true
        } else {
            false
        }
    }

    fn idle(&self) -> bool {
        !self.state.activity.lock().unwrap().outstanding()
            && now_ms().saturating_sub(self.state.last_used_ms.load(Ordering::SeqCst))
                >= IDLE_SHUTDOWN_MS
    }

    pub(super) fn admits(&self, generation: u64) -> bool {
        self.state.enabled.load(Ordering::SeqCst)
            && self.state.generation.load(Ordering::SeqCst) == generation
    }

    fn fail_run<T>(&self, slot: &mut Option<Run>, reason: &str) -> StudioResult<T> {
        *slot = None;
        self.kill_child();
        Err(unavailable(reason))
    }
}

struct ActivityCall {
    state: Arc<State>,
    epoch: u64,
    completed: bool,
}
impl ActivityCall {
    fn new(state: Arc<State>, epoch: u64) -> Self {
        state.activity.lock().unwrap().call(epoch, true);
        Self {
            state,
            epoch,
            completed: false,
        }
    }
}
impl Drop for ActivityCall {
    fn drop(&mut self) {
        if !self.completed {
            // A dropped exchange cannot leave a paid call running with nobody draining its reply.
            // This is the exact owned service child; never a provider/OS/shared renderer process.
            let mut child = self
                .state
                .child
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.state.epoch.load(Ordering::SeqCst) == self.epoch {
                if let Some(child) = child.as_mut() {
                    let _ = child.start_kill();
                }
            }
            self.state.activity.lock().unwrap().end(self.epoch);
        } else {
            self.state.activity.lock().unwrap().call(self.epoch, false);
        }
    }
}

async fn receive_reply(
    receiver: &mut tokio::sync::mpsc::Receiver<std::io::Result<Frame>>,
) -> std::io::Result<Option<Frame>> {
    receiver.recv().await.transpose()
}

/// Sole owner of stdout, so settlement/death is observed while nobody asks the plugin anything.
/// Notifications never accumulate in a queue; at most one bounded reply may be waiting.
async fn read_service(
    mut stdout: ChildStdout,
    replies: tokio::sync::mpsc::Sender<std::io::Result<Frame>>,
    state: std::sync::Weak<State>,
    epoch: u64,
) {
    let mut sequence = 0u64;
    let mut window = Instant::now();
    let mut count = 0u32;
    let result: std::io::Result<()> = async {
        loop {
            let Some(frame) = read_frame(&mut stdout).await? else {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "service output closed",
                ));
            };
            let head: serde_json::Value = frame.decode()?;
            if let Some(activity) = head.get("activity") {
                let now = Instant::now();
                if now.duration_since(window).as_secs() >= 1 {
                    window = now;
                    count = 0;
                }
                count += 1;
                let revision = activity["sequence"]
                    .as_u64()
                    .filter(|revision| *revision > sequence);
                let busy = activity["busy"].as_bool();
                if frame.json.len() > 256
                    || !frame.blob.is_empty()
                    || head.as_object().is_none_or(|head| head.len() != 1)
                    || activity
                        .as_object()
                        .is_none_or(|activity| activity.len() != 3)
                    || activity["version"] != 1
                    || revision.is_none()
                    || busy.is_none()
                    || count > 64
                {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "invalid or excessive activity notifications",
                    ));
                }
                sequence = revision.unwrap();
                if let Some(state) = state.upgrade() {
                    state
                        .activity
                        .lock()
                        .unwrap()
                        .observe(epoch, busy.unwrap(), now);
                } else {
                    return Ok(());
                }
            } else if replies.try_send(Ok(frame)).is_err() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "unsolicited service replies",
                ));
            }
        }
    }
    .await;
    if let Some(state) = state.upgrade() {
        state.activity.lock().unwrap().end(epoch);
        // A broken/malicious activity stream must not leave its child or busy work running unseen.
        if result.is_err() {
            let mut child = state
                .child
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.epoch.load(Ordering::SeqCst) == epoch {
                if let Some(child) = child.as_mut() {
                    let _ = child.start_kill();
                }
            }
        }
    }
    if let Err(error) = result {
        let _ = replies.try_send(Err(error));
    }
}

fn now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
}

fn unavailable(reason: &str) -> StudioError {
    StudioError::recoverable(
        "SERVICE_UNAVAILABLE",
        format!("The plugin service is unavailable: {reason}"),
    )
}

fn disabled() -> StudioError {
    unavailable("the plugin is disabled")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A stand-in service: echoes the request, or misbehaves on demand (`fail`, `garbage`, `hang`).
    const ECHO_SERVICE: &str = r#"
let buf = Buffer.alloc(0);
let activitySequence = 0;
// What a pending request still owes, by id: sent when its cancel frame arrives.
const pending = new Map();
const frameOf = (head) => {
  const json = Buffer.from(JSON.stringify(head));
  const h = Buffer.alloc(8); h.writeUInt32BE(json.length, 0); h.writeUInt32BE(0, 4);
  return Buffer.concat([h, json]);
};
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    if (buf.length < 8) return;
    const j = buf.readUInt32BE(0), b = buf.readUInt32BE(4);
    if (buf.length < 8 + j + b) return;
    const req = JSON.parse(buf.subarray(8, 8 + j).toString());
    const blob = buf.subarray(8 + j, 8 + j + b);
    buf = buf.subarray(8 + j + b);
    // A cancel frame finishes the pending request it names, as `serve` does; a cancel for an id
    // that is not pending is ignored, and nothing replies to the frame itself.
    if (req.op === undefined && req.cancel !== undefined) {
      const owed = pending.get(req.cancel);
      if (owed !== undefined) { pending.delete(req.cancel); process.stdout.write(owed); }
      continue;
    }
    if (req.op.startsWith("activity") && req.activityProtocol === 1) {
      const activity = busy => process.stdout.write(frameOf({activity:{version:1,sequence:++activitySequence,busy}}));
      activity(req.op !== "activity-settle");
      if (req.op === "activity-exit") setTimeout(() => process.exit(0), 100);
      if (req.op === "activity-close-output") { setTimeout(() => { process.stdout.on("error", () => {}); try { process.stdout._handle?.close?.(); } catch {} try { require("node:fs").closeSync(1); } catch {} }, 100); setInterval(() => {}, 1000); }
      if (req.op === "activity-flood") setTimeout(() => { for(let i=0;i<70;i++) activity(true); }, 100);
      if (req.op === "activity-late-settle") setTimeout(() => activity(false), 100);
    }
    if (req.op === "hang") {
      pending.set(req.id, frameOf({ id: req.id, err: { code: "CANCELLED", message: "The call was cancelled.", recoverable: true } }));
      continue;
    }
    // An answer cut after its header and four bytes of JSON; the rest is written on the cancel.
    if (req.op === "partial") {
      const whole = frameOf({ id: req.id, ok: { value: { op: "partial" } } });
      process.stdout.write(whole.subarray(0, 12));
      pending.set(req.id, whole.subarray(12));
      continue;
    }
    if (req.op === "garbage") { process.stdout.write(Buffer.from([0, 0, 0, 2, 0, 0, 0, 0, 0x7b, 0x7b])); continue; }
    const head = req.op === "fail"
      ? { id: req.id, err: { code: "BOOM", message: "no", recoverable: true } }
      : { id: req.id, ok: { value: { op: req.op, workspace: req.workspace, canWrite: req.can_write,
          secret: req.secret ?? null, body: req.body, blob: blob.length } } };
    const json = Buffer.from(JSON.stringify(head));
    const h = Buffer.alloc(8); h.writeUInt32BE(json.length, 0); h.writeUInt32BE(blob.length, 4);
    process.stdout.write(Buffer.concat([h, json, blob]));
  }
});
"#;

    pub(crate) struct EchoLauncher;

    /// The Node these tests run their stand-in service with: the override, else the first on PATH.
    pub(crate) fn test_node() -> PathBuf {
        if let Some(over) = std::env::var_os("CADRE_PLUGIN_NODE") {
            return PathBuf::from(over);
        }
        crate::node_runtime::system_candidates(
            std::env::var_os("PATH").as_deref(),
            &crate::node_runtime::extra_dirs(None),
        )
        .into_iter()
        .next()
        .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "node.exe" } else { "node" }))
    }

    impl Launcher for EchoLauncher {
        fn spawn(&self) -> std::io::Result<Child> {
            cadre_process::tokio_command(test_node())
                .arg("-e")
                .arg(ECHO_SERVICE)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .kill_on_drop(true)
                .spawn()
        }
    }

    pub(crate) fn echo_supervisor() -> Arc<Supervisor> {
        Arc::new(Supervisor::new(Arc::new(EchoLauncher)))
    }

    async fn activity_call(supervisor: &Supervisor, op: &str) {
        supervisor
            .call(
                supervisor.generation(),
                op,
                "/w",
                false,
                serde_json::json!({}),
                None,
                Vec::new(),
            )
            .await
            .unwrap();
    }
    async fn wait_inactive(supervisor: &Supervisor) {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while supervisor.has_active_work() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("settlement or death releases without another request");
    }
    #[tokio::test]
    async fn background_work_survives_its_reply_and_settles_without_a_poll_or_window() {
        let supervisor = echo_supervisor();
        activity_call(&supervisor, "activity-late-settle").await;
        assert!(
            supervisor.has_active_work(),
            "the request returned while the actual job continues"
        );
        supervisor.state.last_used_ms.store(0, Ordering::SeqCst);
        assert!(
            !supervisor.stop_if_idle().await,
            "the idle sweeper must spare active background work"
        );
        wait_inactive(&supervisor).await;
        assert!(
            supervisor.stop_if_idle().await,
            "the settled child may be swept"
        );
    }
    #[tokio::test]
    async fn missing_heartbeat_releases_sleep_prevention_but_never_kills_the_existing_job() {
        let supervisor = echo_supervisor();
        activity_call(&supervisor, "activity").await;
        supervisor.state.activity.lock().unwrap().observe(
            supervisor.epoch(),
            true,
            Instant::now() - super::super::activity::HEARTBEAT_TTL,
        );
        supervisor.state.last_used_ms.store(0, Ordering::SeqCst);
        assert!(
            !supervisor.has_active_work(),
            "the expired heartbeat releases the sleep request"
        );
        assert!(
            !supervisor.stop_if_idle().await,
            "only settlement or death may make the existing job idle"
        );
        activity_call(&supervisor, "activity-settle").await;
        supervisor.state.last_used_ms.store(0, Ordering::SeqCst);
        assert!(supervisor.stop_if_idle().await);
    }
    /// A minimal stand-in service that writes frames with raw `fs.writeSync(1, ...)` and closes fd
    /// 1 directly with `fs.closeSync(1)`, never touching `process.stdout`. Accessing `process.stdout`
    /// lazily initializes libuv's stdio pipe handle, which prevents closing the OS stdout pipe handle
    /// on Windows while the process stays alive.
    struct CloseStdoutLauncher;

    impl Launcher for CloseStdoutLauncher {
        fn spawn(&self) -> std::io::Result<Child> {
            const CLOSE_STDOUT_SERVICE: &str = r#"
const fs = require("node:fs");
const writeAll = (buf) => {
  let offset = 0;
  while (offset < buf.length) offset += fs.writeSync(1, buf, offset, buf.length - offset);
};
const frameOf = (head) => {
  const json = Buffer.from(JSON.stringify(head));
  const header = Buffer.alloc(8);
  header.writeUInt32BE(json.length, 0);
  header.writeUInt32BE(0, 4);
  return Buffer.concat([header, json]);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (buf.length < 8) return;
  const j = buf.readUInt32BE(0), b = buf.readUInt32BE(4);
  if (buf.length < 8 + j + b) return;
  const req = JSON.parse(buf.subarray(8, 8 + j).toString());
  buf = buf.subarray(8 + j + b);
  writeAll(frameOf({ activity: { version: 1, sequence: 1, busy: true } }));
  writeAll(frameOf({ id: req.id, ok: { value: { op: req.op } } }));
  setTimeout(() => fs.closeSync(1), 100);
  setInterval(() => {}, 1000);
});
"#;
            cadre_process::tokio_command(test_node())
                .arg("-e")
                .arg(CLOSE_STDOUT_SERVICE)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .kill_on_drop(true)
                .spawn()
        }
    }

    #[tokio::test]
    async fn closing_stdout_cannot_leave_an_unobserved_child_running() {
        let supervisor = Arc::new(Supervisor::new(Arc::new(CloseStdoutLauncher)));
        activity_call(&supervisor, "activity-close-output").await;
        wait_inactive(&supervisor).await;
        let until = Instant::now() + std::time::Duration::from_secs(2);
        loop {
            let exited = supervisor
                .state
                .child
                .lock()
                .unwrap()
                .as_mut()
                .unwrap()
                .try_wait()
                .unwrap()
                .is_some();
            if exited {
                break;
            }
            assert!(
                Instant::now() < until,
                "the exact channel-less child must stop"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
    #[tokio::test]
    async fn process_death_disable_and_reenable_cannot_retain_old_activity() {
        let supervisor = echo_supervisor();
        activity_call(&supervisor, "activity-exit").await;
        assert!(supervisor.has_active_work());
        wait_inactive(&supervisor).await;
        // A dead pipe is not replayed: the caller gets an error before a separate explicit retry.
        assert!(supervisor
            .call(
                0,
                "echo",
                "/w",
                false,
                serde_json::json!({}),
                None,
                Vec::new()
            )
            .await
            .is_err());
        activity_call(&supervisor, "activity").await;
        assert!(supervisor.has_active_work());
        let epoch = supervisor.epoch();
        supervisor.disable();
        assert!(!supervisor.has_active_work());
        supervisor.enable();
        warm(&supervisor, supervisor.generation()).await;
        assert!(supervisor.epoch() > epoch);
        assert!(!supervisor.has_active_work());
    }
    #[tokio::test]
    async fn excessive_notifications_end_the_owned_child_and_release_the_hold() {
        let supervisor = echo_supervisor();
        activity_call(&supervisor, "activity-flood").await;
        assert!(supervisor.has_active_work());
        wait_inactive(&supervisor).await;
        let mut child = supervisor.state.child.lock().unwrap();
        if let Some(child) = child.as_mut() {
            // The reader issued start_kill; wait outside a runtime to observe actual termination.
            let until = Instant::now() + std::time::Duration::from_secs(2);
            while matches!(child.try_wait(), Ok(None)) && Instant::now() < until {
                std::thread::yield_now();
            }
            assert!(child.try_wait().unwrap().is_some());
        }
    }
    #[tokio::test]
    async fn an_inflight_service_call_releases_on_cancellation() {
        let supervisor = echo_supervisor();
        warm(&supervisor, 0).await;
        let task = {
            let supervisor = supervisor.clone();
            tokio::spawn(async move {
                supervisor
                    .call_cancellable(
                        0,
                        "hang",
                        "/w",
                        false,
                        serde_json::json!({}),
                        None,
                        Vec::new(),
                        Some(cancel_after(250)),
                    )
                    .await
            })
        };
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while !supervisor.has_active_work() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(task.await.unwrap().unwrap_err().code, "CANCELLED");
        assert!(!supervisor.has_active_work());
    }

    #[tokio::test]
    async fn abandoning_a_live_exchange_stops_only_its_owned_child() {
        let supervisor = echo_supervisor();
        warm(&supervisor, 0).await;
        let task = {
            let supervisor = supervisor.clone();
            tokio::spawn(async move {
                supervisor
                    .call(
                        0,
                        "hang",
                        "/w",
                        false,
                        serde_json::json!({}),
                        None,
                        Vec::new(),
                    )
                    .await
            })
        };
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while !supervisor.has_active_work() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        task.abort();
        let _ = task.await;
        assert!(!supervisor.has_active_work());
        wait_inactive(&supervisor).await;
    }

    /// Notifies the returned signal after `ms`, while the call is waiting on its answer.
    fn cancel_after(ms: u64) -> Arc<tokio::sync::Notify> {
        let cancel = Arc::new(tokio::sync::Notify::new());
        let notifier = Arc::clone(&cancel);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
            notifier.notify_one();
        });
        cancel
    }

    /// One plain call, so the child is running and its epoch is the one a cancel must keep.
    async fn warm(supervisor: &Supervisor, generation: u64) -> u64 {
        supervisor
            .call(
                generation,
                "echo",
                "/w",
                false,
                serde_json::json!({}),
                None,
                Vec::new(),
            )
            .await
            .expect("the warm-up call answers");
        supervisor.epoch()
    }

    /// The call after a cancelled one, on the child `epoch` names: its own answer, nothing stray.
    async fn next_call_answers_on(supervisor: &Supervisor, generation: u64, epoch: u64) {
        assert_eq!(supervisor.epoch(), epoch, "cancelling kept the child");
        let next = supervisor
            .call(
                generation,
                "echo",
                "/w",
                false,
                serde_json::json!({ "n": 2 }),
                None,
                Vec::new(),
            )
            .await
            .expect("the next call answers");
        assert_eq!(next.value["op"], "echo");
        assert_eq!(next.value["body"]["n"], 2);
        assert_eq!(supervisor.epoch(), epoch, "the same child served it");
    }

    /// A call the caller gave up on is stopped: the cancel frame reaches the service, the call
    /// returns its `CANCELLED` answer at once, and the next call on the **same child** gets its own
    /// answer -- the pipe stayed in step.
    #[tokio::test]
    async fn a_cancelled_call_returns_and_the_next_call_on_the_same_child_answers() {
        let supervisor = echo_supervisor();
        let generation = supervisor.generation();
        let epoch = warm(&supervisor, generation).await;
        let started = std::time::Instant::now();
        let hung = supervisor
            .call_cancellable(
                generation,
                "hang",
                "/w",
                false,
                serde_json::json!({}),
                None,
                Vec::new(),
                Some(cancel_after(300)),
            )
            .await;
        let error = hung.expect_err("a cancelled call answers with an error");
        assert_eq!(error.code, "CANCELLED");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(10),
            "returned on the cancel, not the timeout"
        );
        next_call_answers_on(&supervisor, generation, epoch).await;
    }

    /// The cancel lands with the answer **half read**. The call reads on and returns the answer that
    /// won the race; a read dropped and restarted after the cancel would take the rest of that
    /// frame for a header, and the pipe would be out of step for good.
    #[tokio::test]
    async fn a_cancel_landing_mid_answer_reads_that_answer_to_its_end() {
        let supervisor = echo_supervisor();
        let generation = supervisor.generation();
        let epoch = warm(&supervisor, generation).await;
        let answer = supervisor
            .call_cancellable(
                generation,
                "partial",
                "/w",
                false,
                serde_json::json!({}),
                None,
                Vec::new(),
                Some(cancel_after(300)),
            )
            .await
            .expect("the answer that won the race");
        assert_eq!(answer.value["op"], "partial");
        next_call_answers_on(&supervisor, generation, epoch).await;
    }

    #[test]
    fn service_environment_excludes_credentials() {
        let values = filtered_service_env([
            ("PATH".into(), "/bin".into()),
            ("OPENAI_API_KEY".into(), "secret".into()),
            ("Temp".into(), "/tmp".into()),
        ]);
        assert_eq!(
            values.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(),
            ["PATH", "Temp"]
        );
    }

    #[tokio::test]
    async fn a_launcher_asks_its_locator_at_every_spawn_and_runs_in_the_service_directory() {
        let root = std::env::temp_dir().join(format!("cadre-launcher-{}", uuid::Uuid::new_v4()));
        let service = root.join("pkg").join("service");
        std::fs::create_dir_all(&service).unwrap();
        std::fs::write(
            service.join("service.mjs"),
            "process.stdout.write(process.cwd())",
        )
        .unwrap();
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let locator: ServiceLocator = {
            let asked = Arc::clone(&asked);
            let service = service.clone();
            Arc::new(move || {
                asked.fetch_add(1, Ordering::SeqCst);
                Some(crate::plugins::packages::ServiceEntry {
                    script: service.join("service.mjs"),
                    cwd: service.clone(),
                })
            })
        };
        let node = test_node();
        let launcher =
            NodeLauncher::with_locator(Arc::new(move || Ok(node.clone())), "pkg", locator);
        assert_eq!(
            asked.load(Ordering::SeqCst),
            0,
            "construction locates nothing"
        );
        let child = launcher.spawn().expect("spawned");
        let out = child.wait_with_output().await.unwrap();
        assert_eq!(
            std::fs::canonicalize(String::from_utf8(out.stdout).unwrap().trim()).unwrap(),
            std::fs::canonicalize(&service).unwrap()
        );
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        launcher
            .spawn()
            .expect("spawned again")
            .wait_with_output()
            .await
            .unwrap();
        assert_eq!(
            asked.load(Ordering::SeqCst),
            2,
            "every spawn asks the locator afresh"
        );
        assert!(format!("{launcher:?}").contains("pkg"), "{launcher:?}");

        let node: NodeResolver = Arc::new(|| Ok(PathBuf::from("node")));
        let none: ServiceLocator = Arc::new(|| None);
        let missing = NodeLauncher::with_locator(Arc::clone(&node), "ghost-plugin", none)
            .spawn()
            .unwrap_err();
        assert_eq!(missing.kind(), std::io::ErrorKind::NotFound);
        assert!(
            missing
                .to_string()
                .contains("no package on this machine provides ghost-plugin's service"),
            "{missing}"
        );

        let gone = root.join("gone").join("service.mjs");
        let vanished: ServiceLocator = {
            let gone = gone.clone();
            Arc::new(move || {
                Some(crate::plugins::packages::ServiceEntry {
                    script: gone.clone(),
                    cwd: gone.parent().unwrap().to_path_buf(),
                })
            })
        };
        let vanished = NodeLauncher::with_locator(Arc::clone(&node), "pkg", vanished)
            .spawn()
            .unwrap_err();
        assert_eq!(vanished.kind(), std::io::ErrorKind::NotFound);
        assert!(
            vanished.to_string().contains(&format!(
                "the plugin service is missing: {}",
                gone.display()
            )),
            "{vanished}"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Node resolves a relative script against the child's cwd, which is the service directory and
    /// not the daemon's; a relative `CADRE_PLUGIN_ROOT` would otherwise hand it a path that only
    /// resolved from where the daemon was started.
    #[test]
    fn a_relative_script_is_handed_to_node_absolute() {
        let relative = PathBuf::from("Cargo.toml");
        assert!(
            relative.is_file() && relative.is_relative(),
            "runs from the crate directory"
        );
        let locator: ServiceLocator = {
            let relative = relative.clone();
            Arc::new(move || {
                Some(crate::plugins::packages::ServiceEntry {
                    script: relative.clone(),
                    cwd: PathBuf::from("."),
                })
            })
        };
        let launcher =
            NodeLauncher::with_locator(Arc::new(|| Ok(PathBuf::from("node"))), "pkg", locator);
        let entry = launcher.located().expect("located");
        assert!(entry.script.is_absolute(), "{}", entry.script.display());
        assert!(entry.cwd.is_absolute(), "{}", entry.cwd.display());
        assert_eq!(
            entry.script,
            std::env::current_dir().unwrap().join(&relative)
        );
    }

    #[tokio::test]
    async fn a_call_round_trips_the_frame_and_a_domain_error_keeps_the_run() {
        let supervisor = echo_supervisor();
        let generation = supervisor.generation();
        let reply = supervisor
            .call(
                generation,
                "ping",
                "/ws",
                true,
                serde_json::json!({ "n": 1 }),
                Some("k".into()),
                vec![7; 3],
            )
            .await
            .unwrap();
        assert_eq!(reply.value["op"], "ping");
        assert_eq!(reply.value["workspace"], "/ws");
        assert_eq!(reply.value["canWrite"], true);
        assert_eq!(reply.value["secret"], "k");
        assert_eq!(reply.value["blob"], 3);
        assert_eq!(reply.blob, vec![7; 3]);
        assert_eq!(reply.epoch, 1);
        let error = supervisor
            .call(
                generation,
                "fail",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert_eq!(error.unwrap_err().code, "BOOM");
        let again = supervisor
            .call(
                generation,
                "ping",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert_eq!(
            again.unwrap().epoch,
            1,
            "a domain error does not restart the child"
        );
    }

    #[tokio::test]
    async fn a_malformed_answer_kills_the_run_and_the_next_call_restarts() {
        let supervisor = echo_supervisor();
        let generation = supervisor.generation();
        let broken = supervisor
            .call(
                generation,
                "garbage",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert_eq!(broken.unwrap_err().code, "SERVICE_UNAVAILABLE");
        let reply = supervisor
            .call(
                generation,
                "ping",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert_eq!(reply.unwrap().epoch, 2);
    }

    /// The sweeper passes its idle test, then waits for the call lock; the call it waited behind
    /// used the child and minted tokens against its epoch. Killing the child now invalidates every
    /// one of them (`router.rs` refuses a download whose epoch is not the live one), so the idle
    /// decision has to be re-taken once the lock is held.
    #[tokio::test]
    async fn stop_if_idle_spares_a_child_that_was_used_while_it_waited_for_the_lock() {
        let supervisor = echo_supervisor();
        let generation = supervisor.generation();
        let first = supervisor
            .call(
                generation,
                "ping",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert_eq!(first.unwrap().epoch, 1);
        // The child has been idle for longer than the threshold...
        supervisor
            .state
            .last_used_ms
            .store(now_ms() - IDLE_SHUTDOWN_MS - 1, Ordering::SeqCst);
        // ...and a call is in flight, holding the lock, when the sweeper ticks.
        let in_flight = supervisor.state.run.lock().await;
        let sweeper = {
            let supervisor = Arc::clone(&supervisor);
            tokio::spawn(async move { supervisor.stop_if_idle().await })
        };
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        // The in-flight call completes: it used the child just now, then releases the lock.
        supervisor
            .state
            .last_used_ms
            .store(now_ms(), Ordering::SeqCst);
        drop(in_flight);
        assert!(
            !sweeper.await.unwrap(),
            "a child used moments ago is not idle"
        );
        let next = supervisor
            .call(
                generation,
                "ping",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert_eq!(
            next.unwrap().epoch,
            1,
            "the same run answers, so its tokens are still redeemable"
        );
    }

    #[tokio::test]
    async fn stop_if_idle_stops_a_child_nobody_has_used() {
        let supervisor = echo_supervisor();
        let generation = supervisor.generation();
        supervisor
            .call(
                generation,
                "ping",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await
            .unwrap();
        supervisor
            .state
            .last_used_ms
            .store(now_ms() - IDLE_SHUTDOWN_MS - 1, Ordering::SeqCst);
        assert!(supervisor.stop_if_idle().await);
        assert!(!supervisor.stop_if_idle().await, "nothing left to stop");
        let next = supervisor
            .call(
                generation,
                "ping",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert_eq!(next.unwrap().epoch, 2, "the next call starts a fresh run");
    }

    #[tokio::test]
    async fn disable_interrupts_an_in_flight_call_and_refuses_its_generation() {
        let supervisor = echo_supervisor();
        let generation = supervisor.generation();
        let hung = {
            let supervisor = Arc::clone(&supervisor);
            tokio::spawn(async move {
                supervisor
                    .call(
                        generation,
                        "hang",
                        "/ws",
                        false,
                        serde_json::Value::Null,
                        None,
                        vec![],
                    )
                    .await
            })
        };
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let started = std::time::Instant::now();
        supervisor.disable();
        let outcome = hung.await.unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(outcome.unwrap_err().code, "SERVICE_UNAVAILABLE");
        let stale = supervisor
            .call(
                generation,
                "ping",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert!(stale.is_err(), "the old generation stays refused");
        supervisor.enable();
        let fresh = supervisor
            .call(
                supervisor.generation(),
                "ping",
                "/ws",
                false,
                serde_json::Value::Null,
                None,
                vec![],
            )
            .await;
        assert_eq!(fresh.unwrap().epoch, 2);
    }
}
