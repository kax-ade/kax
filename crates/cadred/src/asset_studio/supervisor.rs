//! The Node child that runs the versioned Asset Studio package, and its lifecycle.
//!
//! One child per daemon, started on the first call and stopped after five idle minutes. Calls are
//! serialised over its stdin/stdout frame (`cadre_plugin_ipc`); a malformed or missing answer
//! kills the run and the next call starts a fresh one. `disable` kills the child immediately —
//! even under an in-flight call — and bumps a generation every admitted call is checked against,
//! so a call authorised before the disable is refused after it.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use cadre_plugin_ipc::{read_frame, write_frame, Frame, ServiceRequest, ServiceResponse};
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

/// `node <service.mjs>`: the Node the runtime store resolves (`crate::node_runtime`), and the
/// plugin's service from `CADRE_PLUGIN_ROOT` or, in a checkout, relative to the running binary.
#[derive(Clone)]
pub struct NodeLauncher {
    node: NodeResolver,
    service: PathBuf,
    plugin_id: Option<String>,
}

impl std::fmt::Debug for NodeLauncher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NodeLauncher")
            .field("service", &self.service)
            .finish_non_exhaustive()
    }
}

impl NodeLauncher {
    /// The production launcher for one bundled plugin: Node from the store, the service from the
    /// environment or checkout under `plugin_id`'s directory.
    #[must_use]
    pub fn new(node_runtime: Arc<crate::node_runtime::NodeRuntimeStore>, plugin_id: &str) -> Self {
        let mut launcher = Self::with_resolver(
            Arc::new(move || {
                node_runtime
                    .resolve()
                    .node
                    .map(|located| located.path)
                    .ok_or_else(|| crate::node_runtime::NOT_FOUND_MESSAGE.to_string())
            }),
            configured_service(plugin_id),
        );
        launcher.plugin_id = Some(plugin_id.to_string());
        launcher
    }

    #[must_use]
    pub fn with_resolver(node: NodeResolver, service: impl Into<PathBuf>) -> Self {
        Self {
            node,
            service: service.into(),
            plugin_id: None,
        }
    }
}

impl Launcher for NodeLauncher {
    fn spawn(&self) -> std::io::Result<Child> {
        // Re-resolve after installation/repair; a missing bundle must not pin a failed path forever.
        let service = self
            .plugin_id
            .as_deref()
            .map(configured_service)
            .unwrap_or_else(|| self.service.clone());
        if !service.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("the plugin service is missing: {}", service.display()),
            ));
        }
        // Resolved per spawn, not per launcher: a Node chosen or downloaded in Settings has to
        // take effect on the next call, and the store's cache makes the ask cheap.
        let node = (self.node)()
            .map_err(|reason| std::io::Error::new(std::io::ErrorKind::NotFound, reason))?;
        let mut command = tokio::process::Command::new(&node);
        // CREATE_NO_WINDOW: tokio's `Command` has its own `creation_flags`, so no std trait is needed.
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        command
            .arg(&service)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .env_clear()
            .envs(filtered_service_env(std::env::vars()))
            .kill_on_drop(true)
            .spawn()
    }
}

/// `CADRE_PLUGIN_ROOT/<plugin_id>/service.mjs` -- the app installs every bundled plugin under one
/// `plugin-bundles/` directory and hands that down -- else `plugins/<plugin_id>/service.mjs` found
/// by walking up from the binary (`crates/target/<profile>/cadre` → the checkout) and then from the cwd.
pub(crate) fn configured_service(plugin_id: &str) -> PathBuf {
    resolve_service(
        plugin_id,
        std::env::var_os("CADRE_PLUGIN_ROOT")
            .map(PathBuf::from)
            .as_deref(),
        &std::env::current_exe().unwrap_or_default(),
        &std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    )
}

fn resolve_service(
    plugin_id: &str,
    explicit_root: Option<&Path>,
    exe: &Path,
    cwd: &Path,
) -> PathBuf {
    if let Some(root) = explicit_root {
        return root.join(plugin_id).join("service.mjs");
    }
    // A daemon started directly (or before the desktop) does not inherit Tauri's environment.
    // Resolve the resources shipped beside this executable, never another installed app.
    if let Some(bin) = exe.parent() {
        for root in [
            bin.join("../Resources/plugin-bundles"),
            bin.join("plugin-bundles"),
        ] {
            let candidate = root.join(plugin_id).join("service.mjs");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    let relative = Path::new("plugins").join(plugin_id).join("service.mjs");
    exe.ancestors()
        .skip(1)
        .take(6)
        .chain(cwd.ancestors().take(3))
        .map(|root| root.join(&relative))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| cwd.join(&relative))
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
    stdout: ChildStdout,
    next_id: u64,
    epoch: u64,
}

struct State {
    run: tokio::sync::Mutex<Option<Run>>,
    /// Held apart from `run` so `disable` can kill under an in-flight call.
    child: std::sync::Mutex<Option<Child>>,
    enabled: AtomicBool,
    generation: AtomicU64,
    epoch: AtomicU64,
    last_used_ms: AtomicU64,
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

    fn kill_child(&self) {
        let mut child = self
            .state
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(mut child) = child.take() {
            let _ = child.start_kill();
        }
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
            *self
                .state
                .child
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(child);
            let epoch = self.state.epoch.fetch_add(1, Ordering::SeqCst) + 1;
            *slot = Some(Run {
                stdin,
                stdout,
                next_id: 1,
                epoch,
            });
        }
        let run = slot.as_mut().expect("run installed");
        let id = run.next_id;
        run.next_id += 1;
        let epoch = run.epoch;
        let request = ServiceRequest::new(id, op, workspace, can_write, body).with_secret(secret);
        let frame = Frame::encode(&request, blob)
            .map_err(|error| StudioError::new("REQUEST_TOO_LARGE", error.to_string()))?;
        let exchanged = tokio::time::timeout(
            std::time::Duration::from_millis(REQUEST_TIMEOUT_MS),
            async {
                write_frame(&mut run.stdin, &frame).await?;
                read_frame(&mut run.stdout).await
            },
        )
        .await;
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
        now_ms().saturating_sub(self.state.last_used_ms.load(Ordering::SeqCst)) >= IDLE_SHUTDOWN_MS
    }

    fn admits(&self, generation: u64) -> bool {
        self.state.enabled.load(Ordering::SeqCst)
            && self.state.generation.load(Ordering::SeqCst) == generation
    }

    fn fail_run<T>(&self, slot: &mut Option<Run>, reason: &str) -> StudioResult<T> {
        *slot = None;
        self.kill_child();
        Err(unavailable(reason))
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
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    if (buf.length < 8) return;
    const j = buf.readUInt32BE(0), b = buf.readUInt32BE(4);
    if (buf.length < 8 + j + b) return;
    const req = JSON.parse(buf.subarray(8, 8 + j).toString());
    const blob = buf.subarray(8 + j, 8 + j + b);
    buf = buf.subarray(8 + j + b);
    if (req.op === "hang") continue;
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
            tokio::process::Command::new(test_node())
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

    #[test]
    fn the_service_script_is_found_from_the_binary_or_the_checkout() {
        for plugin in ["asset-studio", "ui-studio"] {
            let service = configured_service(plugin);
            assert!(service.ends_with(Path::new("plugins").join(plugin).join("service.mjs")));
            assert!(service.is_file(), "{}", service.display());
        }
    }

    #[test]
    fn packaged_service_resolves_without_environment_from_any_working_directory() {
        let root =
            std::env::temp_dir().join(format!("cadre-service-path-{}", uuid::Uuid::new_v4()));
        let contents = root.join("Gear Cadre.app/Contents");
        let bundle = contents.join("Resources/plugin-bundles/asset-studio");
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::create_dir_all(contents.join("MacOS")).unwrap();
        std::fs::write(bundle.join("service.mjs"), "").unwrap();
        let exe = contents.join("MacOS/cadre");
        for cwd in [root.join("home/.cadre"), root.join("other-project")] {
            let service = resolve_service("asset-studio", None, &exe, &cwd);
            assert_eq!(
                service.canonicalize().unwrap(),
                bundle.join("service.mjs").canonicalize().unwrap()
            );
            let explicit = root.join("explicit");
            assert_eq!(
                resolve_service("asset-studio", Some(&explicit), &exe, &cwd),
                explicit.join("asset-studio/service.mjs")
            );
        }
        std::fs::remove_dir_all(root).unwrap();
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
