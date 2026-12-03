//! One machine calling a **service on another machine**, over the relay.
//!
//! Phase 5 gave a *client* fan-out: one desktop holds one relay socket per machine and routes each
//! command by the machine it names. Daemon↔daemon links stayed deferred (D6), and a farm — a service
//! on machine A asking machine B to cook — is the first thing in the tree that needs one.
//!
//! # No new relay route, because the client's route already fits
//!
//! The relay has exactly one way to deliver a client frame to a machine (`onUserFrame`): the
//! connection must **hold** `machine:<id>`, and the frame is then fanned out to `uplink:<id>`. The
//! verdict on holding it is `CanRead(EffectiveRole(user, {machine}))` — the lattice a share already
//! goes through. A daemon that signs in as *its own user* and joins the target's machine room is
//! therefore an ordinary client of that machine, and uses nothing the desktop does not:
//!
//! ```text
//!   daemon A ──user:<A> at handshake──────▶ relay          (principalRoom at admit)
//!            ──room{machine.join B}─────▶ relay          ──CanRead(A on B)──▶ join machine:<B>
//!            ──frame{sealed machine, plugin.call}──▶ relay ──▶ uplink:<B>
//!   daemon B ──frame{sealed machine, targeted at user:<A>}──▶ relay ──▶ this connection
//! ```
//!
//! Two facts make the reply reach *this* connection rather than the caller's own uplink: a reply is
//! a **targeted** frame (`RelayForwarder::caller_for`), which the relay delivers to
//! `user:<senderUserId>`; and a user principal joins `user:<id>` at the handshake, while a machine
//! principal joins only `uplink:<id>`. So the caller must be a user-principal client, not an uplink —
//! which is why this dials a client of its own rather than reusing the binding.
//!
//! # Why the answer is a `PluginResult` and not a new command
//!
//! `plugin.call` is already a `requestId`-correlated command whose answer is
//! `plugin.result`/`plugin.error` on the **caller's own** channel, and the peer's host already
//! refuses a call whose `context.machineId` is not its own. A peer call is therefore the client's
//! call with a machine id the sender does not host. Nothing in the protocol or the relay changed.
//!
//! # Authorization is the answerer's, and it is the account's
//!
//! The peer sees a relay-stamped `senderUserId` — the account this daemon is signed in as — and
//! resolves *that user's* role on itself exactly as it would a desktop viewer's. This module does
//! not forward a role, a `canWrite`, or a workspace grant: it cannot, and it must not. The
//! consequence for a caller is real and is dealt with where the farm's authorization lives: **the
//! peer acts as the account**, so a collaborator must not be able to borrow the owner's rights there.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_archive::HttpTransport;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, MachineInfo, PluginCall, PluginContextRef,
};
use cadre_transport::host::Subscription;
use cadre_transport::session_transport::{SessionTransport, TransportCloseInfo};
use serde_json::Value;
use tokio::sync::oneshot;

use crate::relay_transport::{
    MachineKeyPinStore, RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
};
use crate::rest::RelayRest;

/// How long a peer is given to answer one call, when the caller names nothing.
///
/// Everything crossing this bridge is `requestId`-correlated and quick on its own side —
/// `cook.start` returns a run at once and the *run* is polled — so the bound is about a machine that
/// stopped answering, not about slow work. DESIGN §6's plumbing rule is that a peer which does not
/// answer in N seconds is **reported unanswered**, never silently held.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);

/// How long to wait for the target's grant after a connect that found none.
///
/// `connect` fetches grants itself, so a miss here means the machine published none for this
/// principal. A live push heals the ordinary race ("the machine has not published yet") within a
/// round trip; this window separates that from "never", which is the difference between a sentence
/// naming the cause and a call that sits until its deadline.
const GRANT_WAIT: Duration = Duration::from_secs(3);
const GRANT_POLL: Duration = Duration::from_millis(100);

/// How many target machines one bridge keeps live at once. See `PeerBridge::link`.
pub const MAX_LINKS: usize = 16;

/// Who this bridge speaks as, and where.
#[derive(Clone)]
pub struct PeerIdentity {
    /// The relay origin, `http(s)://host[:port]`.
    pub relay_url: String,
    /// The relay's id for the account whose calls this bridge makes.
    pub user_id: String,
    /// base64 ed25519 public key of that account.
    pub public_key: String,
    /// base64 ed25519 secret key. Never printed — see the `Debug` impl below.
    pub secret_key: String,
}

impl std::fmt::Debug for PeerIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The secret key is deliberately absent, for the reason `RelayIdentity`'s own impl gives.
        f.debug_struct("PeerIdentity")
            .field("relay_url", &self.relay_url)
            .field("user_id", &self.user_id)
            .finish_non_exhaustive()
    }
}

impl PeerIdentity {
    fn relay_identity(&self) -> RelayIdentity {
        RelayIdentity {
            user_id: self.user_id.clone(),
            public_key: self.public_key.clone(),
            secret_key: self.secret_key.clone(),
        }
    }
}

/// One call, as much as the bridge needs to know about it.
#[derive(Clone, Debug)]
pub struct PeerRequest {
    /// The machine that should answer.
    pub machine_id: String,
    /// The directory **on that machine**. `None` or empty makes the call machine-scoped, which a
    /// service contribution whose `scope.min` is `project` refuses.
    pub workspace_path: Option<String>,
    /// The plugin whose service on the peer should answer.
    pub plugin_id: String,
    /// The contribution to address on that plugin — a service id, or the editor a call came from.
    pub contribution_id: String,
    /// The service endpoint, which is the `plugin.call` method.
    pub method: String,
    /// The endpoint's own params, forwarded untouched.
    pub params: Value,
    /// How long to wait for the answer. See [`DEFAULT_TIMEOUT`].
    pub timeout: Duration,
}

impl PeerRequest {
    /// A call with the default deadline.
    #[must_use]
    pub fn new(
        machine_id: impl Into<String>,
        plugin_id: impl Into<String>,
        contribution_id: impl Into<String>,
        method: impl Into<String>,
        params: Value,
    ) -> Self {
        Self {
            machine_id: machine_id.into(),
            workspace_path: None,
            plugin_id: plugin_id.into(),
            contribution_id: contribution_id.into(),
            method: method.into(),
            params,
            timeout: DEFAULT_TIMEOUT,
        }
    }

    /// The directory the peer resolves the call against.
    #[must_use]
    pub fn in_workspace(mut self, path: impl Into<String>) -> Self {
        self.workspace_path = Some(path.into());
        self
    }
}

/// What went wrong, kept apart because each is a different sentence to a person.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PeerError {
    /// The relay refused the room or the dial failed. The relay's denial is uniform, so this cannot
    /// tell "offline" from "not yours" — and says so.
    Unreachable(String),
    /// Connected, but this client holds no key for the machine's scope, so a frame would be dropped
    /// unsent. Almost always "the machine has never published a grant to this account".
    NoKey(String),
    /// The peer answered `plugin.error` — unrouted, disabled, or refused for scope.
    Refused(String),
    /// The peer answered `plugin.result` with `ok:false`: the service ran and declined.
    Failed {
        /// The service's own code, e.g. `NO_PROJECT`.
        code: String,
        /// The sentence it gave for a person.
        message: String,
    },
    /// Nothing came back inside the deadline.
    Unanswered(Duration),
    /// The roster could not be read.
    Roster(String),
}

impl PeerError {
    /// The `code` an agent sees.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unreachable(_) => "PEER_UNREACHABLE",
            Self::NoKey(_) => "PEER_NO_KEY",
            Self::Refused(_) => "PEER_REFUSED",
            Self::Failed { .. } => "PEER_FAILED",
            Self::Unanswered(_) => "PEER_UNANSWERED",
            Self::Roster(_) => "PEER_ROSTER",
        }
    }

    /// The sentence for a person, naming what was wrong and what to do about it.
    #[must_use]
    pub fn message(&self) -> String {
        match self {
            Self::Unreachable(detail) | Self::NoKey(detail) | Self::Refused(detail) => {
                detail.clone()
            }
            Self::Failed { message, .. } => message.clone(),
            Self::Roster(detail) => detail.clone(),
            Self::Unanswered(timeout) => format!(
                "The other machine did not answer within {} seconds. It may be offline or busy; \
                 the call was not queued.",
                timeout.as_secs()
            ),
        }
    }
}

/// Calls to other machines, as one account.
/// Calls from one machine's daemon into services on other machines, as one account.
///
/// Cheap to build and shared behind an `Arc`: one link per target machine is dialled on first use and
/// kept for the life of the bridge.
pub struct PeerBridge {
    identity: PeerIdentity,
    http: Arc<dyn HttpTransport>,
    pins: Option<Arc<dyn MachineKeyPinStore>>,
    links: Mutex<HashMap<String, Arc<Link>>>,
}

impl std::fmt::Debug for PeerBridge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The identity's own `Debug` already withholds the secret key; the link count is the only
        // thing here worth printing.
        f.debug_struct("PeerBridge")
            .field("identity", &self.identity)
            .field(
                "links",
                &self.links.lock().map(|links| links.len()).unwrap_or(0),
            )
            .finish_non_exhaustive()
    }
}

struct Link {
    /// Sealed to the target under this identity. Kept for the bridge's life so the connection, its
    /// key store and its grants survive between calls.
    client: Arc<RelayTransportClient>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Answer>>>>,
    /// Shared with the close handler, which clears it when the relay drops the connection.
    connected: Arc<AtomicBool>,
    /// Serialises concurrent first calls, so N calls at once make one dial.
    dialling: tokio::sync::Mutex<()>,
    /// When this link last carried a call, for the bridge's eviction order.
    last_used: Mutex<std::time::Instant>,
    /// Kept alive for the client's life: dropping one unregisters its handler.
    ///
    /// Behind a `Mutex` because [`Subscription`] is `Send` and not `Sync` — it holds a
    /// `Box<dyn FnOnce + Send>` — and this bridge has to be `Sync` to live in the daemon's router.
    /// The lock is never taken: its only job is ownership.
    _handlers: Mutex<Vec<Subscription>>,
}

enum Answer {
    Result(Value),
    /// `plugin.error`: this daemon could not route the call at all.
    Refused(String),
    /// `plugin.result` with `ok:false`: the service ran and declined, and its code is the one a
    /// caller acts on.
    Failed {
        code: String,
        message: String,
    },
    /// The connection went away under an in-flight call. Its answer died with the socket.
    Dropped,
}

/// One `plugin.result` envelope as an [`Answer`].
///
/// Split out of the event handler so the mapping itself is testable: the handler is a closure
/// registered on a live client, and a test that only reached it through a fake transport would be a
/// test of the fake.
fn answer_of(value: Value) -> Answer {
    match value.get("ok").and_then(Value::as_bool) {
        Some(true) => Answer::Result(value.get("value").cloned().unwrap_or(Value::Null)),
        // The envelope every daemon-runtime and Node service answers with. `ok:false` is the
        // service's own refusal and its `error` carries the code a caller acts on -- dropping that
        // code turns "no project by that id" into "the other machine refused".
        Some(false) => {
            let error = value.get("error");
            Answer::Failed {
                code: error
                    .and_then(|error| error.get("code"))
                    .and_then(Value::as_str)
                    .unwrap_or("PEER_FAILED")
                    .to_owned(),
                message: envelope_message(&value),
            }
        }
        // Not that envelope: hand the payload back rather than lose it.
        None => Answer::Result(value),
    }
}

impl Link {
    fn new(
        identity: &PeerIdentity,
        machine_id: &str,
        http: Arc<dyn HttpTransport>,
        pins: Option<Arc<dyn MachineKeyPinStore>>,
    ) -> Arc<Self> {
        let mut options = RelayTransportClientOptions::new(
            identity.relay_url.clone(),
            machine_id.to_owned(),
            identity.relay_identity(),
            http,
        );
        options.machine_key_pins = pins;
        let client = RelayTransportClient::new(options);
        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<Answer>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let connected = Arc::new(AtomicBool::new(false));
        // Both registered **before** the dial, so neither a reply nor a close can arrive on a
        // connection whose handler was still being installed.
        let events = {
            let pending = Arc::clone(&pending);
            client.on_event(Arc::new(move |event: &DaemonEvent| {
                let (request_id, answer) = match event {
                    DaemonEvent::PluginResult(result) => {
                        let Some(id) = result.request_id.clone() else {
                            return;
                        };
                        (id, answer_of(result.result.clone().unwrap_or(Value::Null)))
                    }
                    DaemonEvent::PluginError(error) => {
                        let Some(id) = error.request_id.clone() else {
                            return;
                        };
                        (id, Answer::Refused(error.message.clone()))
                    }
                    _ => return,
                };
                let sender = pending
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&request_id);
                if let Some(sender) = sender {
                    // The receiver's deadline may have expired; a send to a dropped one is the answer
                    // arriving late, not an error.
                    let _ = sender.send(answer);
                }
            }))
        };
        // **A link whose connection ended is not connected.** The relay client redials an ordinary
        // drop by itself (rooms rejoined, grants re-fetched), and `on_close` does not fire for that:
        // it fires only when the connection is over for good -- a revoked token, a refused
        // certificate, reconnection exhausted. Before this handler the flag latched at the first
        // dial, so after such an end every call wrote into a finished client and waited out its
        // whole deadline until the daemon restarted. Now the next call dials again.
        //
        // In-flight calls are failed here too: their answers died with the connection. A call in
        // flight across a *transient* blip is not failed early -- its reply may or may not survive
        // the redial -- and is bounded by its deadline like any other.
        let closed = {
            let pending = Arc::clone(&pending);
            let connected = Arc::clone(&connected);
            client.on_close(Arc::new(move |_info: &TransportCloseInfo| {
                connected.store(false, Ordering::SeqCst);
                let drained: Vec<oneshot::Sender<Answer>> = pending
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .drain()
                    .map(|(_, sender)| sender)
                    .collect();
                for sender in drained {
                    let _ = sender.send(Answer::Dropped);
                }
            }))
        };
        Arc::new(Self {
            client,
            pending,
            connected,
            dialling: tokio::sync::Mutex::new(()),
            last_used: Mutex::new(std::time::Instant::now()),
            _handlers: Mutex::new(vec![events, closed]),
        })
    }

    async fn ensure_connected(&self, machine_id: &str) -> Result<(), PeerError> {
        if self.connected.load(Ordering::SeqCst) {
            return Ok(());
        }
        let _dial = self.dialling.lock().await;
        if self.connected.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.client.connect().await.map_err(|error| {
            PeerError::Unreachable(format!(
                "Could not reach machine {machine_id} over the relay ({error:?}). The relay answers \
                 the same way for a machine that is offline and for one this account may not see, \
                 so check both.",
            ))
        })?;
        if !self.client.has_machine_key() {
            for _ in 0..(GRANT_WAIT.as_millis() / GRANT_POLL.as_millis().max(1)) {
                if self.client.has_machine_key() {
                    break;
                }
                tokio::time::sleep(GRANT_POLL).await;
            }
        }
        if !self.client.has_machine_key() {
            return Err(PeerError::NoKey(format!(
                "Machine {machine_id} has not published a key grant to this account, so a call to \
                 it would be dropped unsent. That machine has either never joined this relay as \
                 this account or is not running a daemon.",
            )));
        }
        self.connected.store(true, Ordering::SeqCst);
        Ok(())
    }

    async fn call(&self, request: PeerRequest) -> Result<Value, PeerError> {
        // **One deadline for the whole call, not for the reply alone.** The dial and the grant wait
        // are the two places a peer that never answers can actually stall, and they used to sit
        // outside the clock: a `connect()` that hung had no bound at all, and a dial plus the grant
        // window could already outlast the deadline the caller was told about.
        let deadline = tokio::time::Instant::now() + request.timeout;
        match tokio::time::timeout_at(deadline, self.ensure_connected(&request.machine_id)).await {
            Err(_) => return Err(PeerError::Unanswered(request.timeout)),
            Ok(result) => result?,
        }
        *self
            .last_used
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = std::time::Instant::now();
        let request_id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(request_id.clone(), sender);
        self.client.send(&ClientCommand::PluginCall(PluginCall {
            r#type: PluginCall::TYPE.to_string(),
            request_id: Some(request_id.clone()),
            plugin_id: request.plugin_id.clone(),
            contribution_id: request.contribution_id.clone(),
            instance_id: None,
            method: request.method.clone(),
            params: Some(request.params.clone()),
            context: PluginContextRef {
                machine_id: request.machine_id.clone(),
                // No session: this side has none *on that machine*, and inventing one would make the
                // peer's scope check pass while its session lookup failed. Project level is what a
                // service contribution declares as its floor.
                session_id: None,
                workspace_path: request
                    .workspace_path
                    .clone()
                    .filter(|path| !path.is_empty()),
            },
        }));
        match tokio::time::timeout_at(deadline, receiver).await {
            Ok(Ok(Answer::Result(value))) => Ok(value),
            Ok(Ok(Answer::Refused(message))) => Err(PeerError::Refused(message)),
            Ok(Ok(Answer::Failed { code, message })) => Err(PeerError::Failed { code, message }),
            Ok(Ok(Answer::Dropped)) => Err(PeerError::Unreachable(format!(
                "The connection to machine {} dropped while the call was in flight. Nothing was \
                 answered; the next call reconnects.",
                request.machine_id
            ))),
            Ok(Err(_)) => Err(PeerError::Unanswered(request.timeout)),
            Err(_) => {
                // Out of the map, or a late reply removes it; either way the entry must not outlive
                // the wait that owns it.
                self.pending
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&request_id);
                Err(PeerError::Unanswered(request.timeout))
            }
        }
    }
}

/// `{"ok":false,"error":{"code","message",…}}` as one sentence, keeping the code when there is one.
fn envelope_message(value: &Value) -> String {
    let Some(error) = value.get("error") else {
        return "The other machine refused the call without saying why.".to_owned();
    };
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("The other machine refused the call.");
    match error.get("code").and_then(Value::as_str) {
        Some(code) => format!("{message} ({code})"),
        None => message.to_owned(),
    }
}

impl PeerBridge {
    /// A bridge that speaks as `identity`. `pins` is the machine-key pin store a caller shares with
    /// its CLI (`known_machines.json`); `None` trusts on first use, as a fresh install does.
    #[must_use]
    pub fn new(
        identity: PeerIdentity,
        http: Arc<dyn HttpTransport>,
        pins: Option<Arc<dyn MachineKeyPinStore>>,
    ) -> Self {
        Self {
            identity,
            http,
            pins,
            links: Mutex::new(HashMap::new()),
        }
    }

    fn link(&self, machine_id: &str) -> Arc<Link> {
        let (link, evicted) = {
            let mut links = self
                .links
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(link) = links.get(machine_id) {
                return Arc::clone(link);
            }
            // Link construction is synchronous. Store it before unlocking so first callers share
            // its dial lock. The relay dial itself happens outside the map lock.
            let link = Link::new(
                &self.identity,
                machine_id,
                Arc::clone(&self.http),
                self.pins.clone(),
            );
            // **Bounded, least-recently-used out.** Every link holds a relay connection, a key store
            // and a reply subscription, and a caller supplies the machine id -- an agent could name a
            // new one per call. The bound is generous because a real account has a handful of
            // machines; what it stops is a map that grows for the life of the daemon.
            let mut evicted = None;
            if links.len() >= MAX_LINKS {
                let oldest = links
                    .iter()
                    .min_by_key(|(_, link)| {
                        *link
                            .last_used
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                    })
                    .map(|(id, _)| id.clone());
                if let Some(oldest) = oldest {
                    evicted = links.remove(&oldest);
                }
            }
            links.insert(machine_id.to_owned(), Arc::clone(&link));
            (link, evicted)
        };
        if let Some(evicted) = evicted {
            // Off the runtime, so a caller is not held behind someone else's socket teardown.
            tokio::spawn(async move { evicted.client.close().await });
        }
        link
    }

    /// Close every link this bridge holds and forget them.
    ///
    /// For a bridge that is being retired -- its account signed out or re-enrolled -- so its relay
    /// connections do not outlive the credential they authenticated with. Closing a client fires no
    /// `on_close` (see `SessionTransport::on_close`), so in-flight calls on it run to their own
    /// deadline rather than being failed early; a retired bridge is not expected to have any.
    pub async fn close(&self) {
        let links: Vec<Arc<Link>> = self
            .links
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain()
            .map(|(_, link)| link)
            .collect();
        for link in links {
            link.connected.store(false, Ordering::SeqCst);
            link.client.close().await;
        }
    }

    /// Ask `request.machine_id`'s daemon to run one service method, and wait for its answer.
    ///
    /// # Errors
    ///
    /// [`PeerError`], one variant per different sentence: unreachable, no key, refused, failed,
    /// unanswered.
    pub async fn call(&self, request: PeerRequest) -> Result<Value, PeerError> {
        let link = self.link(&request.machine_id);
        link.call(request).await
    }

    /// `GET /machines` — the machines this account can see, as a farm roster.
    ///
    /// # Errors
    ///
    /// [`PeerError::Roster`] when the relay did not answer or refused the list. An empty list is a
    /// real answer (an account on a relay with one machine), so a failure is not flattened into one.
    pub async fn machines(&self) -> Result<Vec<MachineInfo>, PeerError> {
        let rest = RelayRest::new(
            self.identity.relay_url.clone(),
            // Unused by `GET /machines`: the route is scoped to the account, not to a machine.
            String::new(),
            self.identity.public_key.clone(),
            self.identity.secret_key.clone(),
            Arc::clone(&self.http),
        );
        rest.machines().await.map_err(|error| {
            PeerError::Roster(format!(
                "Could not read this account's machines from the relay: {error}"
            ))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_service_refusal_keeps_its_code() {
        let envelope = json!({
            "ok": false,
            "error": { "code": "NO_PROJECT", "message": "No project by that id here.", "recoverable": true }
        });
        assert_eq!(
            envelope_message(&envelope),
            "No project by that id here. (NO_PROJECT)"
        );
    }

    /// The mapping the reply handler runs, not the helper beside it: an `ok:false` envelope must
    /// come out as `Failed` carrying the service's own code. Before the review fix it came out as a
    /// refusal and the code survived only as text appended to the message.
    #[test]
    fn an_ok_false_reply_is_a_failure_with_the_service_s_code() {
        let answer = answer_of(json!({
            "ok": false,
            "error": { "code": "NO_PROJECT", "message": "No project by that id here." }
        }));
        match answer {
            Answer::Failed { code, message } => {
                assert_eq!(code, "NO_PROJECT");
                assert!(
                    message.starts_with("No project by that id here."),
                    "{message}"
                );
            }
            _ => panic!("an ok:false reply must map to Failed"),
        }
    }

    #[test]
    fn an_ok_false_reply_without_a_code_still_fails_with_the_bridge_s_code() {
        assert!(matches!(
            answer_of(json!({ "ok": false, "error": { "message": "Stopped." } })),
            Answer::Failed { code, .. } if code == "PEER_FAILED"
        ));
    }

    #[test]
    fn an_ok_true_reply_is_its_value_and_a_bare_payload_is_kept() {
        assert!(matches!(
            answer_of(json!({ "ok": true, "value": { "run": 1 } })),
            Answer::Result(value) if value == json!({ "run": 1 })
        ));
        assert!(matches!(
            answer_of(json!({ "other": 2 })),
            Answer::Result(value) if value == json!({ "other": 2 })
        ));
    }

    #[test]
    fn a_refusal_without_a_code_is_the_message_alone() {
        let envelope = json!({ "ok": false, "error": { "message": "Stopped." } });
        assert_eq!(envelope_message(&envelope), "Stopped.");
    }

    #[test]
    fn an_envelope_with_no_error_says_so_rather_than_printing_null() {
        let envelope = json!({ "ok": false });
        assert_eq!(
            envelope_message(&envelope),
            "The other machine refused the call without saying why."
        );
    }

    #[test]
    fn an_unanswered_call_names_the_deadline_it_waited() {
        let error = PeerError::Unanswered(Duration::from_secs(60));
        assert_eq!(error.code(), "PEER_UNANSWERED");
        assert!(
            error.message().contains("60 seconds"),
            "{}",
            error.message()
        );
    }

    #[test]
    fn a_peer_identity_debug_never_prints_the_secret() {
        let identity = PeerIdentity {
            relay_url: "http://127.0.0.1:1".into(),
            user_id: "u-1".into(),
            public_key: "pk".into(),
            secret_key: "SUPER-SECRET".into(),
        };
        let rendered = format!("{identity:?}");
        assert!(!rendered.contains("SUPER-SECRET"), "{rendered}");
    }
}
