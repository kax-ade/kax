//! `createAdapterRegistry` — and the trait bridge the TypeScript never needed.
//!
//! # Why a bridge exists at all
//!
//! In TypeScript there is one `AgentAdapter` interface, declared in `@cadre/adapter` and imported
//! by the daemon. Here there are two: `cadre_adapter::AgentAdapter` (what the vendor drivers
//! implement) and `cadre_daemon::AgentAdapter` (what the manager consumes). That is not
//! duplication by accident — `cadre-daemon`'s manifest explains that it deliberately does not
//! depend on `cadre-adapter`, so that the arbitration core can be tested without a vendor driver
//! anywhere near it, and `cadre-adapter/src/../types.rs` is a *narrowing* rather than a copy.
//!
//! The consequence is that **nothing in the workspace implemented both traits**, so no built
//! artifact could have started a real agent. [`BridgedAdapter`] is that implementation, and this is
//! the first code that could have discovered whether the two shapes actually meet.
//!
//! # Where the conversion loses something, and what each loss costs
//!
//! 1. **`cols` / `rows` narrow from `i64` to `u16`.** The daemon types them from the protocol
//!    (JSON numbers); the adapter types them as a terminal size. Out-of-range values are **clamped
//!    into `1..=u16::MAX`**, not silently zeroed: a `cols: 0` is a terminal one column wide,
//!    which is a size no ConPTY or `openpty` accepts, so passing it through would turn a nonsense
//!    request into a spawn failure with an unrelated message. Negative and absurd values are the
//!    same case. Fenced by `clamping_a_terminal_size_never_produces_zero`.
//! 2. **`can_set_model` has no honest source.** The daemon asks the *session* ("can you change
//!    model without a restart?") and prices a rebind on the answer; the adapter crate expresses the
//!    capability as a `set_model` whose default body returns `Err`, which is a thing you can only
//!    discover by *calling* it — and calling it to find out would change the model. So the answer
//!    is supplied at registration, by the party that knows: this file. It is `true` for exactly one
//!    adapter, `claude` (the SDK one), which is exactly the set of adapters that override
//!    `setModel` in `packages/adapter/src` — verified by reading, and pinned by
//!    `only_the_claude_sdk_adapter_claims_in_place_model_change`.
//!
//!    The error direction is the safe one: `false` costs a restart the session did not need,
//!    `true` on an adapter that cannot would make a T0 rebind report success and change nothing.
//! 3. **`pty()` is dropped.** `cadre_daemon::AgentSession` has no terminal channel, matching that
//!    crate's statement that `pty.attach` / `pty.input` are unanswered. So a `pty` binding starts a
//!    real terminal, gates its tool calls through the `PreToolUse` hook and mirrors its transcript
//!    into the event log — and its bytes stop here. Nothing pretends otherwise; there is no field
//!    to put them in.
//!
//! # Why `pty` is registered unconditionally, where the TypeScript probes
//!
//! `host.ts` wraps `new ClaudePtyAdapter()` in a `try`/`catch` around `loadNodePty()`, because
//! `node-pty` is a native addon that may not have a prebuild for this platform — and an adapter
//! that fails at `start()` would kill the conversation a T1 rebind was moving. `portable-pty` is a
//! Rust dependency compiled into this binary. There is no load to probe and no way for it to be
//! absent: if `cadred` exists, so does its PTY support. The probe is not "skipped", it is
//! *answered at compile time* — which is the same class of win as `runtime.json` disappearing.

use std::sync::{Arc, Mutex};

use cadre_adapter as ad;
use cadre_daemon as dm;
use futures::StreamExt as _;

/// One `cadre-adapter` driver, wearing the trait `cadre-daemon` consumes.
pub struct BridgedAdapter {
    inner: Arc<dyn ad::AgentAdapter>,
    /// See the module docs: the capability the adapter trait cannot be asked for.
    can_set_model: bool,
}

impl std::fmt::Debug for BridgedAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BridgedAdapter")
            .field("id", &self.inner.id())
            .field("can_set_model", &self.can_set_model)
            .finish()
    }
}

impl BridgedAdapter {
    /// Wrap a driver. `can_set_model` is the registration-site answer to the capability question
    /// the adapter trait cannot express — see the module docs before passing `true`.
    #[must_use]
    pub fn new(inner: Arc<dyn ad::AgentAdapter>, can_set_model: bool) -> Self {
        Self { inner, can_set_model }
    }

    /// What every session of this adapter will report for `can_set_model`.
    ///
    /// Exposed so the registration table can be *asserted* rather than described: reaching the
    /// session's own answer would need a running vendor process, which no unit test has.
    #[must_use]
    pub fn claims_in_place_model_change(&self) -> bool {
        self.can_set_model
    }
}

/// A terminal dimension the daemon received as a JSON number, as a PTY can take it.
///
/// `None` stays `None` (the adapter picks its default). Everything else lands in `1..=u16::MAX`.
/// See the module docs for why a zero is not passed through.
#[must_use]
pub fn clamp_terminal_size(value: Option<i64>) -> Option<u16> {
    value.map(|v| u16::try_from(v.clamp(1, i64::from(u16::MAX))).unwrap_or(u16::MAX))
}

fn to_adapter_options(opts: dm::SpawnOptions) -> ad::SpawnOptions {
    ad::SpawnOptions {
        cwd: opts.cwd,
        // `BTreeMap` -> `serde_json::Map`: both are string-keyed maps of `Value`, and the daemon's
        // ordering is not load-bearing (adapters read keys by name). Collected rather than
        // transmuted because the two types are genuinely different containers.
        args: opts.args.into_iter().collect(),
        model: opts.model,
        env: opts.env,
        mcp_servers: opts.mcp_servers,
        cols: clamp_terminal_size(opts.cols),
        rows: clamp_terminal_size(opts.rows),
    }
}

fn agent_error(err: &ad::AdapterError) -> dm::AgentError {
    // One string, deliberately: `cadre_daemon::AgentError` is a single-variant carrier because
    // every consumer turns it into a sentence for a human, and `AdapterError`'s `Display` already
    // is that sentence. The one variant a caller could branch on — `ReadOnlySession` — is refused
    // by the manager *before* it reaches an adapter (a discovered mirror has no write path), so
    // nothing is lost that anything reads.
    dm::AgentError::new(err.to_string())
}

#[async_trait::async_trait]
impl dm::AgentAdapter for BridgedAdapter {
    fn id(&self) -> &str {
        self.inner.id()
    }

    fn vendor(&self) -> cadre_protocol::generated::Vendor {
        self.inner.vendor()
    }

    fn capabilities(&self) -> dm::AdapterCapabilities {
        let caps = self.inner.capabilities();
        dm::AdapterCapabilities { interactive_approvals: caps.interactive_approvals, mode: caps.mode }
    }

    fn probe(&self) -> Option<dm::AdapterAvailability> {
        self.inner.probe().map(|availability| match availability {
            ad::AdapterAvailability::Available => dm::AdapterAvailability::Available,
            ad::AdapterAvailability::Unavailable { reason } => {
                dm::AdapterAvailability::Unavailable(reason)
            }
        })
    }

    async fn start(&self, opts: dm::SpawnOptions) -> Result<dm::StartedAgent, dm::AgentError> {
        let (session, events) =
            self.inner.start(to_adapter_options(opts)).await.map_err(|e| agent_error(&e))?;
        Ok(dm::StartedAgent {
            session: Arc::new(BridgedSession {
                inner: Arc::from(session),
                can_set_model: self.can_set_model,
            }),
            // The manager's stream is `Result`-typed because it models an agent that can fail
            // mid-run; `cadre-adapter`'s queue carries only events and reports failure as an
            // `error`-kind event instead. So every item is `Ok`, and that is a faithful mapping
            // rather than a swallowed error: there is no `Err` on the input side to lose.
            events: Box::pin(events.into_stream().map(|event| {
                Ok(dm::NormalizedEvent { kind: event.kind, data: event.data })
            })),
        })
    }
}

struct BridgedSession {
    inner: Arc<dyn ad::AgentSession>,
    can_set_model: bool,
}

#[async_trait::async_trait]
impl dm::AgentSession for BridgedSession {
    async fn send(&self, text: &str) -> Result<(), dm::AgentError> {
        self.inner.send(text).await.map_err(|e| agent_error(&e))
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        decision: dm::Decision,
        scope: dm::ApprovalScope,
        by: Option<cadre_daemon::adapter::ApprovalDecider>,
    ) -> Result<(), dm::AgentError> {
        let allow = matches!(decision, dm::Decision::Allow);
        let scope = match scope {
            dm::ApprovalScope::Once => ad::types::ApprovalScope::Once,
            dm::ApprovalScope::Session => ad::types::ApprovalScope::Session,
        };
        let by = by.map(|d| ad::types::ApprovalDecider { user_id: d.user_id, name: d.name });
        self.inner
            .respond_permission(request_id, allow, scope, by.as_ref())
            .await
            .map_err(|e| agent_error(&e))
    }

    async fn stop(&self) -> Result<(), dm::AgentError> {
        self.inner.stop().await.map_err(|e| agent_error(&e))
    }

    fn vendor_session_id(&self) -> Option<String> {
        self.inner.vendor_session_id()
    }

    fn session_scoped_approvals(&self) -> bool {
        self.inner.session_scoped_approvals()
    }

    fn can_set_model(&self) -> bool {
        self.can_set_model
    }

    async fn set_model(&self, model: &str) -> Result<(), dm::AgentError> {
        self.inner.set_model(model).await.map_err(|e| agent_error(&e))
    }

    async fn interrupt(&self) {
        // The daemon's `interrupt` returns nothing, because §4.2's contract is "best effort, and a
        // turn that was not running is not a failure" — which is also what every adapter
        // implementation already does internally (`claude`'s swallows the SDK's rejection). Dropping
        // the `Result` here therefore discards a value that is already `Ok(())` in practice; it is
        // spelled out rather than `let _ =`'d silently so nobody reads it as a lost error path.
        let _ = self.inner.interrupt().await;
    }

    fn tail_offset(&self) -> Option<u64> {
        self.inner.tail_offset()
    }

    fn pty(&self) -> Option<Arc<dyn dm::PtyChannel>> {
        // Presence *is* the advertisement on both sides, so this must be `map` over the adapter's
        // own answer and never a `Some(_)` this bridge invents: a session that reports a terminal it
        // does not have would have the daemon write a `live_session` row naming a pid that is not a
        // PTY child, and the next daemon would refuse to resume that conversation forever.
        self.inner.pty().map(|channel| Arc::new(BridgedPty(channel)) as Arc<dyn dm::PtyChannel>)
    }
}

/// The adapter's terminal channel, in full.
///
/// This used to be `cols`/`rows`/`pid` and nothing else, because the byte stream had nowhere to
/// go: `pty.attach` / `pty.input` / `pty.resize` were unanswered, so forwarding `on_data` would
/// have been a subscription nobody read. `cadre-daemon` now carries the ring, the bridge and
/// those three handlers, so the seam is no longer lossy and the doc comment that said it was has
/// gone with the loss.
///
/// `cadre-daemon/tests/live_terminal.rs` holds a deliberate duplicate of this type. That is not
/// an oversight: the daemon crate must not depend on the composition root, so the *shape* of this
/// seam is re-stated by the test that proves it carries bytes — and if the two ever disagree,
/// that test is what notices.
///
/// The two numeric conversions are the whole reason a bridge exists rather than one shared trait:
/// the adapter speaks `u16` because that is what a ConPTY/termios window is, and the protocol
/// speaks `i64` because that is what JSON gives. A resize whose numbers do not fit `u16` is
/// refused here rather than truncated into a window nobody asked for.
pub(crate) struct BridgedPty(Arc<dyn ad::PtyChannel>);

impl BridgedPty {
    /// Wrap an adapter channel. `pub(crate)` for [`crate::shell`], which crosses this **same** seam
    /// for a plain shell terminal: a second copy of these two numeric conversions is exactly the
    /// fork `lib.rs` warns about, and the day one of them clamped differently from the other, an
    /// agent terminal and a shell terminal would disagree about what a legal window is.
    pub(crate) fn new(channel: Arc<dyn ad::PtyChannel>) -> Self {
        Self(channel)
    }
}

impl dm::PtyChannel for BridgedPty {
    fn cols(&self) -> Option<i64> {
        Some(i64::from(self.0.cols()))
    }

    fn rows(&self) -> Option<i64> {
        Some(i64::from(self.0.rows()))
    }

    fn pid(&self) -> i64 {
        i64::from(self.0.pid())
    }

    fn on_data(&self, listener: dm::PtyDataListener) -> dm::PtySubscription {
        let subscription = self.0.on_data(Box::new(move |chunk| listener(chunk)));
        // The adapter hands back its own guard; the daemon's `PtySubscription` is a closure, so
        // the guard is *moved into* it and dropped when the daemon drops the subscription. A
        // `Mutex<Option<_>>` rather than a bare move because the closure is `Fn`, not `FnOnce`.
        let held = Mutex::new(Some(subscription));
        dm::PtySubscription::new(move || drop(held.lock().unwrap().take()))
    }

    fn write(&self, data: &[u8]) {
        self.0.write(data);
    }

    fn can_pause(&self) -> bool {
        true
    }

    fn pause(&self) -> bool {
        self.0.pause()
    }

    fn resume(&self) -> bool {
        self.0.resume()
    }

    fn resize(&self, cols: i64, rows: i64) -> bool {
        let (Ok(cols), Ok(rows)) = (u16::try_from(cols), u16::try_from(rows)) else {
            return false;
        };
        self.0.resize(cols, rows)
    }
}

/// The registry `cadre up` runs with: every adapter this build ships, probed but not started.
///
/// Construction has no side effects — no session starts, no vendor process is spawned. The `probe`
/// calls that walk `PATH` happen when something asks for an advertisement, not here.
///
/// Registration **order matters**: `AdapterRegistry::resolve_for_mode` documents that with several
/// candidates for one `(vendor, mode)`, registration order decides. `claude` before `claude-pty`
/// keeps the SDK adapter the default for `claude/sdk`, and `claude-pty` is the only `claude/pty`.
#[must_use]
pub fn create_adapter_registry() -> dm::AdapterRegistry {
    let mut registry = dm::AdapterRegistry::new();
    for adapter in registrations() {
        registry.register(Arc::new(adapter));
    }
    registry
}

/// The registration table, as concrete types so a test can read the flags back off it.
///
/// `create_adapter_registry` immediately erases these into `Arc<dyn AgentAdapter>`, after which the
/// `can_set_model` answer is unreachable — and a table that cannot be inspected is a table whose
/// only fence is the reader's attention.
#[must_use]
pub fn registrations() -> Vec<BridgedAdapter> {
    vec![
        // `true` here and nowhere else — see the module docs.
        BridgedAdapter::new(Arc::new(ad::claude::ClaudeAdapter::new()), true),
        BridgedAdapter::new(Arc::new(ad::codex_app_server::CodexAppServerAdapter::new()), false),
        BridgedAdapter::new(Arc::new(ad::pty::ClaudePtyAdapter::default()), false),
    ]
}

/// The two read-only transcript mirrors, for [`crate::mirror`].
///
/// Deliberately **not** in [`create_adapter_registry`], exactly as in `host.ts`: a tail adapter is
/// not something `session.spawn` may select. It is handed to discovery, which builds a tailer for a
/// transcript it found. Registering it would make `--adapter claude-tail` a spawnable mode and let
/// a client ask CADRE to "run" a file.
#[must_use]
pub fn tail_adapter(vendor: cadre_protocol::generated::Vendor) -> Arc<dyn ad::AgentAdapter> {
    match vendor {
        cadre_protocol::generated::Vendor::Claude => Arc::new(ad::claude_tail::ClaudeTailAdapter),
        cadre_protocol::generated::Vendor::Codex => Arc::new(ad::codex_tail::CodexTailAdapter),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{SessionMode, Vendor};

    #[test]
    fn clamping_a_terminal_size_never_produces_zero() {
        // The three shapes a JSON number can arrive in that a PTY cannot accept.
        assert_eq!(clamp_terminal_size(Some(0)), Some(1));
        assert_eq!(clamp_terminal_size(Some(-40)), Some(1));
        assert_eq!(clamp_terminal_size(Some(1_000_000)), Some(u16::MAX));
        // …and the ordinary one, unchanged.
        assert_eq!(clamp_terminal_size(Some(120)), Some(120));
        assert_eq!(clamp_terminal_size(None), None);
    }

    #[test]
    fn only_the_claude_sdk_adapter_claims_in_place_model_change() {
        // The capability table the adapter trait cannot be asked for. If a future adapter gains
        // `set_model`, this test is where the registration has to be updated to match — which is
        // the point: the answer lives at the registration site, so its fence does too.
        let claimed: Vec<String> = registrations()
            .iter()
            .filter(|a| a.claims_in_place_model_change())
            .map(|a| dm::AgentAdapter::id(a).to_string())
            .collect();
        assert_eq!(claimed, vec!["claude".to_string()]);
        // And the whole table is registered, so "only claude" is a statement about all three.
        let registered: Vec<String> =
            registrations().iter().map(|a| dm::AgentAdapter::id(a).to_string()).collect();
        assert_eq!(registered, vec!["claude", "codex-app-server", "claude-pty"]);
    }

    /// A session that records what the bridge handed it. `cadre-adapter`'s trait requires `Debug`;
    /// `cadre-daemon`'s does not, which is one more place the two shapes differ.
    #[derive(Debug, Default)]
    struct RecordingSession {
        seen: std::sync::Mutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl ad::AgentSession for RecordingSession {
        async fn send(&self, text: &str) -> Result<(), ad::AdapterError> {
            self.seen.lock().unwrap().push(format!("send:{text}"));
            Ok(())
        }

        async fn respond_permission(
            &self,
            request_id: &str,
            allow: bool,
            scope: ad::types::ApprovalScope,
            by: Option<&ad::types::ApprovalDecider>,
        ) -> Result<(), ad::AdapterError> {
            self.seen.lock().unwrap().push(format!(
                "permission:{request_id}:{allow}:{scope:?}:{}",
                by.map_or("-".to_string(), |d| d.name.clone())
            ));
            Ok(())
        }

        async fn stop(&self) -> Result<(), ad::AdapterError> {
            Ok(())
        }

        async fn set_model(&self, model: &str) -> Result<(), ad::AdapterError> {
            self.seen.lock().unwrap().push(format!("model:{model}"));
            Ok(())
        }
    }

    #[tokio::test]
    async fn a_denial_crosses_the_seam_as_allow_false_with_its_decider() {
        // The lossy half of the permission conversion: the daemon speaks `Decision` + a decider it
        // owns, the adapter speaks a bool + a borrowed decider. Getting the bool inverted would
        // turn every refusal into an approval, which is the one failure a gate may not have.
        let inner = Arc::new(RecordingSession::default());
        let session = BridgedSession { inner: Arc::clone(&inner) as Arc<dyn ad::AgentSession>, can_set_model: false };
        dm::AgentSession::respond_permission(
            &session,
            "r-1",
            dm::Decision::Deny,
            dm::ApprovalScope::Session,
            Some(cadre_daemon::adapter::ApprovalDecider { user_id: "u1".into(), name: "Ada".into() }),
        )
        .await
        .expect("delegated");
        dm::AgentSession::respond_permission(&session, "r-2", dm::Decision::Allow, dm::ApprovalScope::Once, None)
            .await
            .expect("delegated");
        assert_eq!(
            *inner.seen.lock().unwrap(),
            vec!["permission:r-1:false:Session:Ada", "permission:r-2:true:Once:-"]
        );
    }

    #[tokio::test]
    async fn a_session_that_cannot_change_model_says_so_while_still_delegating() {
        // Registration says "no", so the manager prices a model change as a T1 restart — but the
        // call itself is not intercepted here. If it were, a registration mistake would be
        // invisible; instead the adapter's own `Err` is what a caller sees.
        let inner = Arc::new(RecordingSession::default());
        let session = BridgedSession { inner: Arc::clone(&inner) as Arc<dyn ad::AgentSession>, can_set_model: false };
        assert!(!dm::AgentSession::can_set_model(&session));
        dm::AgentSession::set_model(&session, "opus").await.expect("delegated");
        assert_eq!(*inner.seen.lock().unwrap(), vec!["model:opus"]);
    }

    #[test]
    fn the_registry_advertises_both_vendors_and_the_pty_mode() {
        let registry = create_adapter_registry();
        // `supported` is the product fact and must not depend on what is installed on this machine
        // — that is `available`, which is deliberately not asserted here (CI has no `claude`).
        let mut vendors = registry.supported_vendors();
        vendors.sort_by_key(|v| format!("{v:?}"));
        assert_eq!(vendors, vec![Vendor::Claude, Vendor::Codex]);
        let modes = registry.modes_for(Vendor::Claude);
        assert!(modes.contains(&SessionMode::Pty), "pty must be a legal rebind destination: {modes:?}");
        assert!(modes.contains(&SessionMode::Sdk), "{modes:?}");
    }
}
