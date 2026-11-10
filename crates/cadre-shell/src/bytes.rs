//! The two seams this crate deliberately does not implement: the terminal's **byte path** and the
//! **process** behind it.
//!
//! # Why the byte path is a trait and not a port
//!
//! `ShellManager` in TypeScript constructs a `PtyBridge` (`packages/daemon/src/pty/bridge.ts`) and
//! drives it: attach, detach, write, resize, snapshot, dispose, `clearRing`, `retainedBytes`. That
//! bridge is **shared with the agent PTY path** — the same class is constructed with an
//! `agent:`-kinded target for a session's terminal — and it carries three mechanisms whose entire
//! value is that there is exactly one of each: the 8 ms coalescing window, the pause/resume
//! backpressure policy with its two thresholds, and the ring's byte *and* age bound.
//!
//! A copy of it inside a shell-only crate would be a fork of all three. The first time the agent
//! path's high-water mark moved and the shell path's did not, the daemon would have two answers to
//! "how far behind may a viewer get", and nothing would say so. So the bridge is named here as
//! [`ShellBytes`] and implemented elsewhere: `cadre_daemon::pty::PtyBridge` is that one
//! implementation, kinded with a `shell` target so it spells `shell.*` itself, and
//! `cadred::shell::ShellBridge` is the adapter that wears this trait over it. Nothing in
//! [`crate::manager`] changed when it landed, which was the point of naming the seam.
//!
//! What the trait pins down, so an implementer cannot get it wrong silently, are the two rules the
//! manager depends on and cannot enforce: [`ShellBytes::dispose`] flushes and is called **before**
//! `shell.closed` reaches anybody, and [`ShellBytes::snapshot`] flushes too. The second is not
//! free — `PtyBridge::snapshot` deliberately does not flush on its own, so the adapter asks — and
//! without it `ShellManager::resize` broadcasts a screen missing whatever the coalescing window was
//! holding.
//!
//! # Why the process is a trait too
//!
//! `cadre_adapter::spawn_shell` returns a concrete `ShellHandle` that owns a real ConPTY. The
//! TypeScript injects `spawn` for the same reason this does: the authorization arithmetic — who may
//! open, who may reach, how many there may be — is the part worth thousands of assertions, and
//! every one of them would otherwise cost a process. [`RealShellProcess`] is the one-line adapter
//! to the real thing, so the indirection costs a `dyn` call per terminal lifecycle event and
//! nothing per byte.

use std::sync::Arc;

use cadre_adapter::types::PtyChannel;
use cadre_protocol::generated::{BinaryFrameHeader, DaemonEvent};

/// One subscriber's end of the byte stream.
///
/// `send` is infallible by signature, exactly as `reply(event): void` is: a send that cannot be
/// delivered is a closed connection, which the manager learns from
/// [`crate::ShellManager::on_disconnect`] rather than from a return value forty call sites would
/// discard.
pub trait ShellSink: Send + Sync {
    fn send(&self, event: &DaemonEvent);

    /// **Does this sink have a genuinely raw byte path?**
    ///
    /// `false` by default, which is the same statement `sendBinary?: undefined` makes — and the
    /// question has to be *askable* rather than merely answerable. A [`ShellBytes`] implementation
    /// over a shared fan-out (`PtyBridge`) prefers the byte path whenever the subscriber it is
    /// handed has one, so it must be able to decide per subscriber which path to build. Handing it
    /// an unconditional [`Self::send_binary`] is the worse of the two errors and the one this method
    /// exists to prevent: every text-only viewer would then be sent frames it drops on the floor and
    /// would receive **nothing at all**, silently.
    ///
    /// A defaulted `send_binary` cannot answer this. `Option<BinarySender>` on `PtySubscriber` can,
    /// which is why the two shapes differ; this is the seam that lets one be built from the other.
    fn accepts_binary(&self) -> bool {
        false
    }

    /// The raw-frame path, used only when the client asked for binary **and** the transport carries
    /// bytes without re-encoding — i.e. only when [`Self::accepts_binary`] is `true`. Defaulted to a
    /// no-op so a text-only sink states its shape once, in `accepts_binary`.
    fn send_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) {
        let _ = (header, payload);
    }

    /// Bytes accepted but not yet on the wire, if this channel can say. `None` is not zero — a
    /// caller reading zero would conclude the subscriber is keeping up.
    fn buffered_bytes(&self) -> Option<u64> {
        None
    }
}

/// One terminal's retained window and fan-out — `PtyBridge`, as the manager needs it.
pub trait ShellBytes: Send + Sync + std::fmt::Debug {
    /// Subscribe a connection. Re-attaching an already-attached connection replaces its sink,
    /// which is what a client reconnecting a panel does.
    fn attach(&self, connection_id: &str, sink: Arc<dyn ShellSink>);
    fn detach(&self, connection_id: &str);

    /// Keystrokes for the PTY master. **Does not decide who may write** — that is
    /// [`crate::ShellManager`]'s, because a component that both holds the write handle and judges
    /// the writer is one refactor away from doing neither.
    fn write(&self, data: &[u8]);

    fn resize(&self, cols: u16, rows: u16);

    /// The retained window as a `shell.snapshot` event, addressed to this terminal.
    ///
    /// Every path that reads the ring must flush the pending coalescing batch first, or a joiner
    /// receives that batch twice — once inside its snapshot and once as the delta that follows.
    fn snapshot(&self) -> DaemonEvent;

    /// Live geometry, **read rather than cached**: these follow a resize, and a consumer that
    /// captured them at open would letterbox every viewer against a size the child no longer has.
    fn cols(&self) -> u16;
    fn rows(&self) -> u16;

    /// Stop, **flushing whatever the coalescing window is holding**.
    ///
    /// The order is load-bearing and it is the manager's contract with this trait: for a shell that
    /// pending batch is usually the most important output there is — the last line of the command
    /// that just ended — and a client is entitled to tear its panel down the instant it sees
    /// `shell.closed`. So everything the terminal ever produced must have been delivered before
    /// anybody is told it ended. [`crate::ShellManager`] calls this before it broadcasts, and an
    /// implementation that defers the flush breaks a rule it can see stated here and nowhere else.
    fn dispose(&self);

    /// Drop the retained bytes.
    ///
    /// Separate from [`Self::dispose`] because §7 requires the ring cleared on **revocation** as
    /// well as on close, and because "nobody has a handle to it any more" is a statement about this
    /// process's object graph rather than about what is in its heap.
    fn clear_ring(&self);

    /// How much retained output this terminal is still holding.
    ///
    /// The number is the point: without it, "the ring was cleared" is a claim about a private field
    /// that nothing outside can check, and a test asserting it would be asserting on the
    /// implementation it is testing.
    fn retained_bytes(&self) -> u64;
}

/// Build one terminal's byte path.
///
/// `on_activity` is handed in rather than subscribed to, because the manager must fan activity out
/// through its **own** authorized-viewer list. Routing it through a global event handler is the
/// fan-out that would put one principal's terminal activity on every connection.
pub struct ShellBytesRequest {
    pub terminal_id: String,
    pub channel: Arc<dyn PtyChannel>,
    pub on_activity: Arc<dyn Fn(DaemonEvent) + Send + Sync>,
}

impl std::fmt::Debug for ShellBytesRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShellBytesRequest")
            .field("terminal_id", &self.terminal_id)
            .finish_non_exhaustive()
    }
}

pub type ShellBytesFactory = Arc<dyn Fn(ShellBytesRequest) -> Arc<dyn ShellBytes> + Send + Sync>;

/// The shell process, as the manager uses it.
pub trait ShellProcess: Send + Sync + std::fmt::Debug {
    fn pid(&self) -> u32;
    /// The program actually launched, for a panel title. **Display text, never a command to
    /// re-run.**
    fn shell(&self) -> &str;
    fn channel(&self) -> Arc<dyn PtyChannel>;

    /// Kill the shell **and everything under it**, escalating if it does not go.
    ///
    /// `force` skips the polite signal and the grace period, and exists for exactly one caller: the
    /// daemon shutting down. The escalation is a *timer*, and a process that is about to exit
    /// cannot promise to still be running when it fires.
    fn close(&self, force: bool);

    /// Call `listener` once, with the exit status, when the shell ends.
    ///
    /// A registration rather than an `async fn` so that the manager's `open` stays synchronous —
    /// which is not a style choice: §5 asks for caps "enforced atomically against concurrent
    /// opens", and that holds only while no await sits between counting and reserving.
    fn on_exit(&self, listener: Box<dyn FnOnce(i32) + Send>);
}

/// [`cadre_adapter::pty::ShellHandle`] as a [`ShellProcess`].
#[derive(Debug)]
pub struct RealShellProcess {
    handle: Arc<cadre_adapter::pty::ShellHandle>,
}

impl RealShellProcess {
    /// Launch a reply command using an embedder-supplied native Cadre supervisor executable.
    /// The path is trusted host configuration, never a client-provided command field.
    ///
    /// # Errors
    /// Returns native shell/supervisor/PTY startup errors.
    pub fn spawn_command_with_host(
        options: &cadre_adapter::pty::SpawnShellOptions,
        command: &str,
        host: &std::path::Path,
    ) -> Result<Arc<dyn ShellProcess>, std::io::Error> {
        Ok(Arc::new(Self {
            handle: Arc::new(cadre_adapter::pty::shell::spawn_shell_command_with_host(
                options, command, host,
            )?),
        }))
    }

    /// Launch an explicit reply command.
    ///
    /// # Errors
    /// Returns the native shell/PTY startup error.
    pub fn spawn_command(
        options: &cadre_adapter::pty::SpawnShellOptions,
        command: &str,
    ) -> Result<Arc<dyn ShellProcess>, std::io::Error> {
        Ok(Arc::new(Self {
            handle: Arc::new(cadre_adapter::pty::shell::spawn_shell_command(
                options, command,
            )?),
        }))
    }

    /// Launch a shell for real.
    ///
    /// # Errors
    ///
    /// A PTY that could not be allocated, or a shell that could not be started — a cwd that does
    /// not exist is the common one, and it reaches the caller as a `shell.error` rather than as a
    /// panic.
    pub fn spawn(
        options: &cadre_adapter::pty::SpawnShellOptions,
    ) -> Result<Arc<dyn ShellProcess>, std::io::Error> {
        Ok(Arc::new(Self {
            handle: Arc::new(cadre_adapter::pty::spawn_shell(options)?),
        }))
    }
}

impl ShellProcess for RealShellProcess {
    fn pid(&self) -> u32 {
        self.handle.pid
    }

    fn shell(&self) -> &str {
        &self.handle.shell
    }

    fn channel(&self) -> Arc<dyn PtyChannel> {
        self.handle.channel()
    }

    fn close(&self, force: bool) {
        self.handle.close(force);
    }

    fn on_exit(&self, listener: Box<dyn FnOnce(i32) + Send>) {
        let handle = Arc::clone(&self.handle);
        // A task rather than a thread: the wait is already a `watch` receiver inside the handle, so
        // this costs a future rather than an OS thread per terminal. It requires a runtime, which
        // is why `spawn` is injected — a unit test of the authorization arithmetic needs neither.
        tokio::spawn(async move {
            let exit = handle.wait().await;
            #[allow(clippy::cast_possible_wrap)]
            listener(exit.exit_code as i32);
        });
    }
}
