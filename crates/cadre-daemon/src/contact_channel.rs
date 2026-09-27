//! `packages/daemon/src/contact-channel.ts` — routing an unanswered approval to a human who is not
//! looking at the app (Slack/email via HumanLayer in production).

use std::collections::HashMap;
use std::sync::Mutex;

use cadre_protocol::generated::Viewer;
use tokio::sync::oneshot;

/// Context delivered to an out-of-band approver.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalContext {
    pub session_id: String,
    pub request_id: String,
    pub tool: Option<String>,
    pub cwd: Option<String>,
    pub vendor: Option<String>,
}

/// An out-of-band approval answer. `approver` is synthetic (not a connected client).
#[derive(Clone, Debug, PartialEq)]
pub struct ChannelDecision {
    pub decision: crate::adapter::Decision,
    pub approver: Viewer,
}

#[async_trait::async_trait]
pub trait ContactChannel: Send + Sync {
    /// Resolve when an engineer responds, or `None` on timeout/error (leave pending).
    async fn request_approval(&self, ctx: ApprovalContext) -> Option<ChannelDecision>;

    /// Stop waiting because the request was resolved in-app first, or the daemon gave up.
    ///
    /// Takes **both** ids, because an adapter `requestId` is only unique within its session: keyed
    /// by `requestId` alone, resolving one session's `r-1` cancels another session's, and a channel
    /// keeping one pending map per id loses the first of two identically-named requests entirely.
    fn cancel(&self, _session_id: &str, _request_id: &str) {}
}

/// Key for the `(sessionId, requestId)` pair. NUL separator — see the manager's `escalation_key`.
fn pending_key(session_id: &str, request_id: &str) -> String {
    format!("{session_id}\u{0}{request_id}")
}

/// In-memory channel for tests/dev: records requests; the test resolves them.
#[derive(Default)]
pub struct InMemoryContactChannel {
    inner: Mutex<InMemoryState>,
}

#[derive(Default)]
struct InMemoryState {
    requests: Vec<ApprovalContext>,
    canceled: Vec<String>,
    pending: HashMap<String, oneshot::Sender<Option<ChannelDecision>>>,
}

impl InMemoryContactChannel {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn requests(&self) -> Vec<ApprovalContext> {
        self.inner.lock().unwrap().requests.clone()
    }

    #[must_use]
    pub fn canceled(&self) -> Vec<String> {
        self.inner.lock().unwrap().canceled.clone()
    }

    #[must_use]
    pub fn was_requested(&self, request_id: &str) -> bool {
        self.inner
            .lock()
            .unwrap()
            .requests
            .iter()
            .any(|r| r.request_id == request_id)
    }

    /// Deliver an out-of-band answer. `session_id` is only needed when two sessions raised the same
    /// `requestId`, which is exactly the case the composite key exists for.
    pub fn answer(
        &self,
        request_id: &str,
        decision: crate::adapter::Decision,
        approver: Viewer,
        session_id: Option<&str>,
    ) {
        let target = {
            let state = self.inner.lock().unwrap();
            state
                .requests
                .iter()
                .find(|r| {
                    r.request_id == request_id && session_id.is_none_or(|s| r.session_id == s)
                })
                .map(|r| r.session_id.clone())
        };
        if let Some(session) = target {
            self.settle(
                &session,
                request_id,
                Some(ChannelDecision { decision, approver }),
            );
        }
    }

    fn settle(&self, session_id: &str, request_id: &str, decision: Option<ChannelDecision>) {
        // The sender is taken out under the lock and fired outside it: `send` on a oneshot wakes the
        // waiting task, and waking a task while holding a lock the woken task may want is the same
        // hazard the manager's outbox exists to avoid.
        let sender = self
            .inner
            .lock()
            .unwrap()
            .pending
            .remove(&pending_key(session_id, request_id));
        if let Some(sender) = sender {
            let _ = sender.send(decision);
        }
    }
}

#[async_trait::async_trait]
impl ContactChannel for InMemoryContactChannel {
    async fn request_approval(&self, ctx: ApprovalContext) -> Option<ChannelDecision> {
        let (tx, rx) = oneshot::channel();
        {
            let mut state = self.inner.lock().unwrap();
            state
                .pending
                .insert(pending_key(&ctx.session_id, &ctx.request_id), tx);
            state.requests.push(ctx);
        }
        rx.await.ok().flatten()
    }

    fn cancel(&self, session_id: &str, request_id: &str) {
        self.inner
            .lock()
            .unwrap()
            .canceled
            .push(request_id.to_string());
        self.settle(session_id, request_id, None);
    }
}
