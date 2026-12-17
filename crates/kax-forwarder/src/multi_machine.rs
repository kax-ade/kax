//! `MultiMachineTransport` — one client per machine, one [`SessionTransport`] for the app.
//!
//! Port of `packages/transport/src/multi-machine.ts` (DESIGN.md Phase 5). The pool is what lets one
//! client drive sessions across many machines: the app holds a single transport, and this decides
//! which member each command is for.
//!
//! # The member type is injected, and it stays injected
//!
//! The TypeScript defaults `clientFactory` to `new RelayTransportClient(...)` — the *client-side*
//! relay transport, `packages/transport/src/relay-client.ts`. When this module landed that file was
//! not ported anywhere in this workspace, and [`MultiMachineTransportOptions::client_factory`] was
//! made **required** rather than defaulted because a plausible-looking default would have been a
//! guess.
//!
//! It is ported now — [`crate::relay_transport::RelayTransportClient`], the client-side mirror of
//! [`crate::forwarder`] on the raw-WebSocket seam — so a caller writes
//!
//! ```ignore
//! MultiMachineTransportOptions::new(move |machine_id| {
//!     RelayTransportClient::new(RelayTransportClientOptions::new(
//!         relay_url.clone(), machine_id, identity.clone(), Arc::clone(&http),
//!     )) as Arc<dyn SessionTransport>
//! })
//! ```
//!
//! **The field stays required**, and that is a decision rather than an oversight: a default would
//! have to invent a relay URL, an identity and an HTTP transport — three things only the caller
//! knows, and the identity is a secret key. What the port removes is the *reason* the requirement
//! was uncomfortable, not the requirement.
//!
//! # Three rules that are easy to get subtly wrong
//!
//! **A failed dial resolves rather than erroring.** Every caller fires and forgets — the fan-out
//! reconciler runs off a store subscription — so an error would be one nobody could report. The
//! signal is state instead: [`MultiMachineTransport::machine_dial_failure`] and
//! [`MultiMachineTransport::on_machine_dial_change`], which is also what a caller needs in order to
//! stop drawing the machine as reachable.
//!
//! **A machine inside its backoff window is not dialled at all.** Without that this method is a hot
//! loop by construction: the reconciler runs on *every* store update, which includes every
//! transcript line, so an unreachable-but-registry-online machine used to get a fresh dial for as
//! long as an agent kept talking.
//!
//! **An empty pool is only "closed" if it was once full.** A pool that is empty because no machine
//! has joined yet is *waiting* — `connect()` resolves before the reconciler has anything to add —
//! and calling that closed would report a dead connection on every boot and invite a permanent
//! redial loop. A pool that is empty because its members went away is genuinely carrying nothing,
//! and that is news.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use kax_protocol::generated::{BinaryFrameHeader, ClientCommand, DaemonEvent};
use kax_transport::host::{BinaryFrameMessage, EventHandler, Subscription};
use kax_transport::session_transport::{
    can_receive_binary_frames, BinaryHandler, BoxFuture, CloseHandler, SessionTransport,
    TransportCloseInfo, TransportInfo, TransportMode,
};
use kax_transport::ClientError;

/// Doubling from a second, capped at half a minute — the same shape (and reasoning) as the
/// client's own redial.
///
/// The cap rather than an attempt limit is what makes this bounded: a machine that is unreachable
/// because its daemon is restarting should be picked up again without anyone pressing anything, and
/// one dial per 30 s is not a loop. Giving up permanently would trade this defect for its mirror
/// image — a machine that is online everywhere except in this client, forever.
pub const DIAL_BASE_MS: u64 = 1_000;
/// The ceiling on the dial backoff. See [`DIAL_BASE_MS`].
pub const DIAL_MAX_MS: u64 = 30_000;

/// Why a machine is not in the pool, and when it is worth trying again.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MachineDialFailure {
    /// Which machine.
    pub machine_id: String,
    /// Consecutive failed dials. Resets to zero the moment one succeeds.
    pub attempts: u32,
    /// What the last dial said.
    pub reason: String,
    /// Epoch ms; [`MultiMachineTransport::add_machine`] declines to dial before this.
    pub retry_after: u64,
}

/// A machine's dial state changed.
///
/// An absent `failure` means **nothing is being held against this machine** — which is not the same
/// as "it is in the pool": `remove_machine` and `close` clear the record for a machine that is
/// deliberately gone, and they emit exactly this shape. Ask
/// [`MultiMachineTransport::connected_machines`] for membership; this answers only "is there a dial
/// failure to report".
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MachineDialChange {
    /// Which machine.
    pub machine_id: String,
    /// The failure, or `None` when there is nothing to report.
    pub failure: Option<MachineDialFailure>,
}

/// Builds the pooled client for one machine. See the module docs for why there is no default.
pub type ClientFactory = Arc<dyn Fn(&str) -> Arc<dyn SessionTransport> + Send + Sync>;

/// A dial-state subscriber.
type DialHandler = Arc<dyn Fn(&MachineDialChange) + Send + Sync>;

/// How to build the pool.
pub struct MultiMachineTransportOptions {
    /// Builds the client for one machine. Required — see the module docs.
    pub client_factory: ClientFactory,
    /// The `client.hello` sent to each member the moment its dial succeeds.
    pub client_hello: Option<kax_protocol::generated::ClientHello>,
    /// Whether this pool is pinned to the relay for IP privacy. Reported by
    /// [`SessionTransport::transport_info`]; nothing branches on it here.
    pub relay_only: bool,
    /// Redial policy for a machine whose dial failed. Test hook.
    pub dial_backoff: Option<(u64, u64)>,
    /// The clock the backoff window is measured against. Test hook.
    pub now: Option<Arc<dyn Fn() -> u64 + Send + Sync>>,
}

impl std::fmt::Debug for MultiMachineTransportOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MultiMachineTransportOptions")
            .field("relay_only", &self.relay_only)
            .field("dial_backoff", &self.dial_backoff)
            .finish_non_exhaustive()
    }
}

impl MultiMachineTransportOptions {
    /// The one required field, with every optional one defaulted.
    #[must_use]
    pub fn new(
        client_factory: impl Fn(&str) -> Arc<dyn SessionTransport> + Send + Sync + 'static,
    ) -> Self {
        Self {
            client_factory: Arc::new(client_factory),
            client_hello: None,
            relay_only: false,
            dial_backoff: None,
            now: None,
        }
    }
}

/// One machine's slot in the pool.
struct Member {
    client: Arc<dyn SessionTransport>,
    ready: bool,
    /// Held so the member's subscriptions live exactly as long as its membership: dropping this
    /// unsubscribes, which is what `Subscription`'s `Drop` is for.
    subscriptions: Vec<Subscription>,
    /// The generation of this membership. Delivery checks it, because unsubscribing does not
    /// retract a callback already in flight — after remove-then-re-add, an old client's event would
    /// otherwise arrive stamped with the machine's id and be indistinguishable from the
    /// replacement's.
    generation: u64,
}

impl std::fmt::Debug for Member {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Member")
            .field("generation", &self.generation)
            .finish_non_exhaustive()
    }
}

#[derive(Default)]
struct Handlers {
    events: Vec<(u64, EventHandler)>,
    /// [`MultiMachineTransport::on_machine_event`]'s subscribers — the same stream as `events`,
    /// carrying the machine the event arrived from.
    attributed: Vec<(u64, AttributedEventHandler)>,
    binary: Vec<(u64, BinaryHandler)>,
    close: Vec<(u64, CloseHandler)>,
    dial: Vec<(u64, DialHandler)>,
}

/// An event, and the machine the pool heard it from. See
/// [`MultiMachineTransport::on_machine_event`].
pub type AttributedEventHandler = Arc<dyn Fn(&str, &DaemonEvent) + Send + Sync>;

struct State {
    creating: HashMap<String, u64>,
    members: HashMap<String, Member>,
    session_machine: HashMap<String, String>,
    failures: HashMap<String, MachineDialFailure>,
    /// Whether this pool has ever held a member. See the module docs.
    ever_had_member: bool,
    next_generation: u64,
    closed: bool,
}

struct CreationReservation<'a> {
    state: &'a Mutex<State>,
    machine_id: &'a str,
    generation: u64,
}

impl Drop for CreationReservation<'_> {
    fn drop(&mut self) {
        let mut state = self.state.lock().expect("pool mutex poisoned");
        if state.creating.get(self.machine_id) == Some(&self.generation) {
            state.creating.remove(self.machine_id);
        }
    }
}

/// One [`SessionTransport`] over many machines.
pub struct MultiMachineTransport {
    options: MultiMachineTransportOptions,
    state: Mutex<State>,
    /// Behind its own `Arc` so a [`Subscription`] can hold a `Weak` to *just* the registry. Holding
    /// one to the pool would keep the whole pool — and every member's socket — alive for as long as
    /// any caller forgot to drop a subscription.
    handlers: Arc<Mutex<Handlers>>,
    next_handler_id: AtomicU64,
}

impl std::fmt::Debug for MultiMachineTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MultiMachineTransport")
            .field("machines", &self.connected_machines())
            .field(
                "closed",
                &self.state.lock().expect("pool mutex poisoned").closed,
            )
            .finish_non_exhaustive()
    }
}

impl MultiMachineTransport {
    /// Build an empty pool. Machines join through [`Self::add_machine`].
    #[must_use]
    pub fn new(options: MultiMachineTransportOptions) -> Arc<Self> {
        Arc::new(Self {
            options,
            state: Mutex::new(State {
                creating: HashMap::new(),
                members: HashMap::new(),
                session_machine: HashMap::new(),
                failures: HashMap::new(),
                ever_had_member: false,
                next_generation: 0,
                closed: false,
            }),
            handlers: Arc::new(Mutex::new(Handlers::default())),
            next_handler_id: AtomicU64::new(0),
        })
    }

    /// Dial a machine into the pool.
    ///
    /// Never fails: see the module docs on why a rejection would be unreportable, and
    /// [`Self::machine_dial_failure`] for the signal that replaces it.
    pub async fn add_machine(self: &Arc<Self>, machine_id: &str) {
        let (generation, retrying_a_known_failure) = {
            let mut state = self.state.lock().expect("pool mutex poisoned");
            if state.closed
                || state.creating.contains_key(machine_id)
                || state.members.contains_key(machine_id)
            {
                return;
            }
            let held = state.failures.get(machine_id);
            let retrying = held.is_some();
            if let Some(held) = held {
                if self.clock() < held.retry_after {
                    return;
                }
            }
            state.next_generation += 1;
            let generation = state.next_generation;
            state.creating.insert(machine_id.to_owned(), generation);
            (generation, retrying)
        };

        // Release the reservation if the factory or subscription setup unwinds.
        let reservation = CreationReservation {
            state: &self.state,
            machine_id,
            generation,
        };
        let client = (self.options.client_factory)(machine_id);
        let subscriptions = self.subscribe(machine_id, generation, &client);
        let installed = {
            let mut state = self.state.lock().expect("pool mutex poisoned");
            if state.creating.get(machine_id) == Some(&generation) {
                state.creating.remove(machine_id);
                state.members.insert(
                    machine_id.to_owned(),
                    Member {
                        client: Arc::clone(&client),
                        ready: false,
                        subscriptions,
                        generation,
                    },
                );
                // A first failed dial announces the outage. Retries within that outage leave
                // the notification disarmed.
                state.ever_had_member |= !retrying_a_known_failure;
                true
            } else {
                false
            }
        };
        drop(reservation);
        if !installed {
            client.close().await;
            return;
        }

        match client.connect().await {
            Ok(()) => {
                // `connect()` is several round trips long, and `remove_machine` or `close` can land
                // inside it. A dial that no longer speaks for the machine must not install itself.
                let cleared = {
                    let mut state = self.state.lock().expect("pool mutex poisoned");
                    if state
                        .members
                        .get(machine_id)
                        .is_some_and(|member| member.generation == generation)
                    {
                        Some(state.failures.remove(machine_id).is_some())
                    } else {
                        None
                    }
                };
                let Some(cleared) = cleared else {
                    client.close().await;
                    return;
                };
                let hello = self.options.client_hello.clone();
                if let Some(hello) = hello {
                    client.send(&ClientCommand::ClientHello(hello));
                }
                client.send(&ClientCommand::SessionList(
                    kax_protocol::generated::SessionList {
                        r#type: kax_protocol::generated::SessionList::TYPE.to_owned(),
                    },
                ));
                {
                    let mut state = self.state.lock().expect("pool mutex poisoned");
                    let Some(member) = state.members.get_mut(machine_id) else {
                        return;
                    };
                    if member.generation != generation {
                        return;
                    }
                    member.ready = true;
                }
                self.announce_cleared_failure(machine_id, cleared);
            }
            Err(err) => {
                if let Some((member, failure)) =
                    self.take_failed_member(machine_id, generation, &describe(&err))
                {
                    drop(member);
                    self.announce_dial_change(&MachineDialChange {
                        machine_id: machine_id.to_owned(),
                        failure: Some(failure),
                    });
                    self.announce_close_if_empty(&format!(
                        "no machine in the pool could be reached (last: \"{machine_id}\")"
                    ));
                }
                client.close().await;
            }
        }
    }

    /// Drop a machine, on purpose. Nothing is held against it afterwards.
    pub fn remove_machine(self: &Arc<Self>, machine_id: &str) {
        let (member, cleared) = {
            let mut state = self.state.lock().expect("pool mutex poisoned");
            state.creating.remove(machine_id);
            let member = state.members.remove(machine_id);
            prune_machine_sessions(&mut state, machine_id);
            (member, state.failures.remove(machine_id).is_some())
        };
        // Asked for, so there is nothing wrong with the machine any more. Keeping the record would
        // hold a machine that went offline and came back in a backoff window it did not earn.
        self.announce_cleared_failure(machine_id, cleared);
        if let Some(member) = member {
            let client = member.client;
            drop(member.subscriptions);
            tokio::spawn(async move { client.close().await });
        }
    }

    /// Which machines the pool currently holds.
    #[must_use]
    pub fn connected_machines(&self) -> Vec<String> {
        let mut machines: Vec<String> = self
            .state
            .lock()
            .expect("pool mutex poisoned")
            .members
            .keys()
            .cloned()
            .collect();
        machines.sort();
        machines
    }

    /// Every event, with the machine it arrived from.
    ///
    /// **The pool's attribution, never the payload's, and it travels *with* the event.**
    /// `SessionSummary.machineId` carries whatever the client that spawned the session put in its
    /// `session.spawn` — `kax spawn` sends the literal `"cli"` in both implementations — so it
    /// names the asker, not the host. A subscriber that needs to know which machine spoke must not
    /// read that field, and must not look the answer up separately either: a second lookup is a
    /// second lock acquisition that a concurrent `remove_machine` can invalidate, and its "not
    /// found" branch has to invent something. Here there is nothing to invent — the subscription
    /// this event arrived on is bound to exactly one machine, and that id is the first argument.
    ///
    /// [`SessionTransport::on_event`] stays for subscribers that do not care.
    pub fn on_machine_event(
        &self,
        handler: impl Fn(&str, &DaemonEvent) + Send + Sync + 'static,
    ) -> Subscription {
        let id = self.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.handlers
            .lock()
            .expect("handler mutex poisoned")
            .attributed
            .push((id, Arc::new(handler)));
        self.unsubscriber(id, |handlers| &mut handlers.attributed)
    }

    /// Why this machine is not in the pool, or `None` when nothing is wrong with it.
    #[must_use]
    pub fn machine_dial_failure(&self, machine_id: &str) -> Option<MachineDialFailure> {
        self.state
            .lock()
            .expect("pool mutex poisoned")
            .failures
            .get(machine_id)
            .cloned()
    }

    /// Every machine the pool currently cannot reach.
    #[must_use]
    pub fn machine_dial_failures(&self) -> Vec<MachineDialFailure> {
        self.state
            .lock()
            .expect("pool mutex poisoned")
            .failures
            .values()
            .cloned()
            .collect()
    }

    /// A machine became unreachable, or reachable again.
    ///
    /// The one signal a caller can drive a UI and a retry timer from: a row that says "online" for a
    /// machine whose commands are being dropped is worse than an offline one, and a backoff window
    /// nobody schedules against is only retried by whatever store traffic happens to arrive next.
    pub fn on_machine_dial_change(
        &self,
        handler: impl Fn(&MachineDialChange) + Send + Sync + 'static,
    ) -> Subscription {
        let id = self.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.handlers
            .lock()
            .expect("handler mutex poisoned")
            .dial
            .push((id, Arc::new(handler)));
        self.unsubscriber(id, |handlers| &mut handlers.dial)
    }

    // ---------------------------------------------------------------- internals

    /// One subscription set per machine, covering both directions of inbound traffic plus the
    /// member's own death, released by dropping the returned vector.
    ///
    /// Binary rides the same lifecycle as text so a machine that joins or leaves mid-flight cannot
    /// end up half-subscribed, and every callback re-checks the **generation**: unsubscribing does
    /// not retract a callback already in flight, so after remove-then-re-add an old client's frame
    /// would otherwise arrive stamped with the machine's id and be indistinguishable from the
    /// replacement's — satisfying the wrong read, or corrupting one in progress.
    fn subscribe(
        self: &Arc<Self>,
        machine_id: &str,
        generation: u64,
        client: &Arc<dyn SessionTransport>,
    ) -> Vec<Subscription> {
        let mut subscriptions = Vec::new();

        let pool = Arc::downgrade(self);
        let id = machine_id.to_owned();
        subscriptions.push(client.on_event(Arc::new(move |event: &DaemonEvent| {
            let Some(pool) = pool.upgrade() else { return };
            if pool.is_current(&id, generation) {
                pool.forward(&id, event);
            }
        })));

        let pool = Arc::downgrade(self);
        let id = machine_id.to_owned();
        if let Some(subscription) = client.on_binary(Arc::new(move |frame: &BinaryFrameMessage| {
            let Some(pool) = pool.upgrade() else { return };
            if pool.is_current(&id, generation) {
                pool.forward_binary(&id, frame);
            }
        })) {
            subscriptions.push(subscription);
        }

        let pool = Arc::downgrade(self);
        let id = machine_id.to_owned();
        subscriptions.push(client.on_close(Arc::new(move |info: &TransportCloseInfo| {
            let Some(pool) = pool.upgrade() else { return };
            pool.on_member_closed(&id, generation, info);
        })));

        subscriptions
    }

    /// A member that dies takes its machine out of the pool, and the *last* one to die takes the
    /// pool with it.
    ///
    /// Not forwarded per machine, because `SessionTransport` has one connection state and the
    /// engine has one status: a pool that still reaches three of four machines is connected. What
    /// the engine must not be told is that a pool reaching nothing is fine.
    fn on_member_closed(&self, machine_id: &str, generation: u64, info: &TransportCloseInfo) {
        let reason = info
            .reason
            .clone()
            .unwrap_or_else(|| format!("machine \"{machine_id}\" disconnected"));
        let Some((member, failure)) = self.take_failed_member(machine_id, generation, &reason)
        else {
            return;
        };
        // The transport may still hold its close handler registry while calling us.
        tokio::spawn(async move {
            drop(member.subscriptions);
            member.client.close().await;
        });
        self.announce_dial_change(&MachineDialChange {
            machine_id: machine_id.to_owned(),
            failure: Some(failure),
        });
        self.announce_close_if_empty(&reason);
    }

    fn is_current(&self, machine_id: &str, generation: u64) -> bool {
        self.state
            .lock()
            .expect("pool mutex poisoned")
            .members
            .get(machine_id)
            .is_some_and(|member| member.generation == generation)
    }

    fn clock(&self) -> u64 {
        match &self.options.now {
            Some(now) => now(),
            None => std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|since| u64::try_from(since.as_millis()).unwrap_or(u64::MAX))
                .unwrap_or(0),
        }
    }

    /// Remove only the failed attempt and record its retry window in the same transition.
    fn take_failed_member(
        &self,
        machine_id: &str,
        generation: u64,
        reason: &str,
    ) -> Option<(Member, MachineDialFailure)> {
        let (base, max) = self
            .options
            .dial_backoff
            .unwrap_or((DIAL_BASE_MS, DIAL_MAX_MS));
        let mut state = self.state.lock().expect("pool mutex poisoned");
        if state.members.get(machine_id)?.generation != generation {
            return None;
        }
        let member = state.members.remove(machine_id)?;
        prune_machine_sessions(&mut state, machine_id);
        let attempts = state
            .failures
            .get(machine_id)
            .map_or(0, |failure| failure.attempts)
            + 1;
        let widened = base.saturating_mul(1u64 << attempts.saturating_sub(1).min(32));
        let failure = MachineDialFailure {
            machine_id: machine_id.to_owned(),
            attempts,
            reason: reason.to_owned(),
            retry_after: self.clock() + widened.min(max),
        };
        state
            .failures
            .insert(machine_id.to_owned(), failure.clone());
        Some((member, failure))
    }

    fn announce_cleared_failure(&self, machine_id: &str, cleared: bool) {
        if cleared {
            self.announce_dial_change(&MachineDialChange {
                machine_id: machine_id.to_owned(),
                failure: None,
            });
        }
    }

    fn announce_dial_change(&self, change: &MachineDialChange) {
        let handlers: Vec<_> = self
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .dial
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in handlers {
            handler(change);
        }
    }

    /// Report that the pool now reaches nothing — but only when it once reached something and
    /// nobody asked us to stop.
    fn announce_close_if_empty(&self, reason: &str) {
        {
            let mut state = self.state.lock().expect("pool mutex poisoned");
            if state.closed || !state.ever_had_member || !state.members.is_empty() {
                return;
            }
            // Re-armed by the next successful `add_machine`, so a pool that refills and empties
            // again says so twice — two separate outages, two separate answers.
            state.ever_had_member = false;
        }
        let info = TransportCloseInfo {
            code: None,
            reason: Some(reason.to_owned()),
        };
        let handlers: Vec<_> = self
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .close
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in handlers {
            handler(&info);
        }
    }

    fn forward(&self, machine_id: &str, event: &DaemonEvent) {
        if let DaemonEvent::SessionListResult(result) = event {
            let mut state = self.state.lock().expect("pool mutex poisoned");
            for session in &result.sessions {
                state
                    .session_machine
                    .insert(session.session_id.clone(), machine_id.to_owned());
            }
        } else if let Some(session_id) =
            kax_protocol::serde_support::extract_top_level_session_id(event)
        {
            let mut state = self.state.lock().expect("pool mutex poisoned");
            state
                .session_machine
                .insert(session_id, machine_id.to_owned());
        }
        let (handlers, attributed) = {
            let held = self.handlers.lock().expect("handler mutex poisoned");
            (
                held.events
                    .iter()
                    .map(|(_, handler)| Arc::clone(handler))
                    .collect::<Vec<_>>(),
                held.attributed
                    .iter()
                    .map(|(_, handler)| Arc::clone(handler))
                    .collect::<Vec<_>>(),
            )
        };
        for handler in handlers {
            handler(event);
        }
        for handler in attributed {
            handler(machine_id, event);
        }
    }

    /// Stamp the source machine on the way in, so a caller holding one subscription for the whole
    /// pool can tell whose bytes these are.
    ///
    /// The id is the pool's own — the subscription this frame arrived on is bound to exactly one
    /// machine — and it overrides whatever the header carried. Attribution is something the pool
    /// knows; taking the sender's word for it would let a machine label its bytes as another's, and
    /// the header is not authenticated (the relay authenticates the *frame*, not this field).
    fn forward_binary(&self, machine_id: &str, frame: &BinaryFrameMessage) {
        let tagged;
        let frame = if frame.header.machine_id.as_deref() == Some(machine_id) {
            frame
        } else {
            let mut header = frame.header.clone();
            header.machine_id = Some(machine_id.to_owned());
            tagged = BinaryFrameMessage {
                header,
                payload: frame.payload.clone(),
            };
            &tagged
        };
        let handlers: Vec<_> = self
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .binary
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in handlers {
            handler(frame);
        }
    }

    /// The one place a binary frame's machine is decided: the header's own `machineId`, or the
    /// machine that owns its session. A header with neither has no route and is dropped, exactly as
    /// an unroutable text command is.
    fn binary_target(&self, header: &BinaryFrameHeader) -> Option<Arc<dyn SessionTransport>> {
        let state = self.state.lock().expect("pool mutex poisoned");
        let machine_id = header.machine_id.clone().or_else(|| {
            header
                .session_id
                .as_ref()
                .and_then(|session_id| state.session_machine.get(session_id).cloned())
        })?;
        state
            .members
            .get(&machine_id)
            .map(|member| Arc::clone(&member.client))
    }

    fn member(&self, machine_id: &str) -> Option<Arc<dyn SessionTransport>> {
        self.state
            .lock()
            .expect("pool mutex poisoned")
            .members
            .get(machine_id)
            .map(|member| Arc::clone(&member.client))
    }

    fn all_members(&self) -> Vec<Arc<dyn SessionTransport>> {
        self.state
            .lock()
            .expect("pool mutex poisoned")
            .members
            .values()
            .map(|member| Arc::clone(&member.client))
            .collect()
    }

    /// A subscription that removes handler `id` from whichever registry `pick` names.
    ///
    /// `Weak`, because a caller may drop the pool before it drops the subscription — see the
    /// [`Self::handlers`] field.
    fn unsubscriber(
        &self,
        id: u64,
        pick: fn(&mut Handlers) -> &mut dyn HandlerList,
    ) -> Subscription {
        let handlers = Arc::downgrade(&self.handlers);
        Subscription::new(move || {
            if let Some(handlers) = handlers.upgrade() {
                let mut handlers = handlers.lock().expect("handler mutex poisoned");
                pick(&mut handlers).remove(id);
            }
        })
    }
}

/// Erases the element type of the four handler vectors so one unsubscribe closure serves all of
/// them. A four-way enum would be the alternative and would put the same match in four places.
trait HandlerList {
    fn remove(&mut self, id: u64);
}

impl<T> HandlerList for Vec<(u64, T)> {
    fn remove(&mut self, id: u64) {
        self.retain(|(existing, _)| *existing != id);
    }
}

fn prune_machine_sessions(state: &mut State, machine_id: &str) {
    state.session_machine.retain(|_, owner| owner != machine_id);
}

fn describe(err: &ClientError) -> String {
    err.to_string()
}

impl SessionTransport for MultiMachineTransport {
    fn try_send_spawn(&self, command: &ClientCommand) -> bool {
        self.dispatch_spawn(command)
    }

    fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
        // Machines are connected dynamically by `add_machine`.
        Box::pin(async { Ok(()) })
    }

    fn send(&self, command: &ClientCommand) {
        match command {
            ClientCommand::SessionSpawn(cmd) => {
                if let Some(client) = self.member(&cmd.machine_id) {
                    client.send(command);
                }
            }
            // A hello and a list are for everybody: the pool has one identity and needs every
            // member's session inventory to route by session id afterwards.
            ClientCommand::ClientHello(_) | ClientCommand::SessionList(_) => {
                for client in self.all_members() {
                    client.send(command);
                }
            }
            // D1's root-scoped operations address a machine, never a session: the daemon serves its
            // own filesystem, and a remote session has none.
            ClientCommand::ProjectAddCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::FsListDirCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::FsRootsCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::FsStatCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::FsReadFileCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::FsWriteFileCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::FsMkdirCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::FsDeleteCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::FsRenameCmd(cmd) => self.send_to(&cmd.machine_id, command),
            // Addressed by machine like the rest; the daemon refuses it unless the caller is local.
            ClientCommand::FsOpenNativeCmd(cmd) => self.send_to(&cmd.machine_id, command),
            ClientCommand::ProjectListCmd(_)
            | ClientCommand::ProjectRemoveCmd(_)
            | ClientCommand::ProjectReconnectCmd(_)
            | ClientCommand::WorktreeListCmd(_)
            | ClientCommand::WorktreeCreateCmd(_)
            | ClientCommand::WorktreeRemoveCmd(_)
            | ClientCommand::WorktreeMergeCmd(_)
            | ClientCommand::WorktreeOpenReviewCmd(_) => {
                for client in self.all_members() {
                    client.send(command);
                }
            }
            ClientCommand::RequestCancel(cmd) => match &cmd.machine_id {
                // A cancel names its machine when the caller knows it. Without one it is broadcast:
                // a cancel is idempotent and cheap, and a machine with nothing in flight under that
                // requestId simply answers `outcome: "unknown"`.
                Some(machine_id) => self.send_to(machine_id, command),
                None => {
                    for client in self.all_members() {
                        client.send(command);
                    }
                }
            },
            ClientCommand::BinaryEnvelope(envelope) => {
                // Bulk payloads route on the header, which is where a binary frame carries its
                // addressing. Same rule as `send_binary`, read from the same place.
                if let Some(client) = self.binary_target(&envelope.header) {
                    client.send(command);
                }
            }
            // Plain shell terminals are **local-only**, and this pool is a set of *remote* machines.
            // A shell command sent over it would be refused at the far end anyway — the daemon
            // requires a server-verified local transport — so forwarding it would spend a round trip
            // to be told no, and broadcasting one would ask every machine in the pool.
            ClientCommand::ShellOpen(_)
            | ClientCommand::ShellList(_)
            | ClientCommand::ShellAttach(_)
            | ClientCommand::ShellDetach(_)
            | ClientCommand::ShellInput(_)
            | ClientCommand::ShellResize(_)
            | ClientCommand::ShellSnapshotCmd(_)
            | ClientCommand::ShellClaim(_)
            | ClientCommand::ShellClose(_) => {}
            // Control messages for one local daemon. A relay pool has no single daemon to answer for
            // them, and shutting down a remote machine's daemon is never something a fan-out should
            // do.
            ClientCommand::DaemonInfoCmd(_) | ClientCommand::DaemonShutdownCmd(_) => {}
            other => {
                // The protocol has a large and growing set of machine-addressed commands. Keep the
                // routing rule data-driven so adding one does not silently fall into the
                // session-only arm below. Session commands do not carry machineId, while every
                // machine command does, except plugin.call whose address lives in context.
                let Ok(value) = serde_json::to_value(other) else {
                    return;
                };
                if let Some(machine_id) = value.get("machineId").and_then(|v| v.as_str()) {
                    self.send_to(machine_id, command);
                    return;
                }
                if value.get("type").and_then(|v| v.as_str()) == Some("plugin.call") {
                    if let Some(machine_id) = value
                        .get("context")
                        .and_then(|context| context.get("machineId"))
                        .and_then(|v| v.as_str())
                    {
                        self.send_to(machine_id, command);
                    }
                    return;
                }
                // Everything left is session-scoped, and its machine is whichever one told us
                // about that session. No owner means no route, and it is dropped rather than
                // broadcast: `session.input` fanned out to every machine would be typed into every
                // session that happened to share the id.
                let Some(session_id) = value.get("sessionId").and_then(|v| v.as_str()) else {
                    return;
                };
                let machine_id = self
                    .state
                    .lock()
                    .expect("pool mutex poisoned")
                    .session_machine
                    .get(session_id)
                    .cloned();
                if let Some(machine_id) = machine_id {
                    self.send_to(&machine_id, command);
                }
            }
        }
    }

    fn on_event(&self, handler: EventHandler) -> Subscription {
        let id = self.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.handlers
            .lock()
            .expect("handler mutex poisoned")
            .events
            .push((id, handler));
        self.unsubscriber(id, |handlers| &mut handlers.events)
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let (members, failed) = {
                let mut state = self.state.lock().expect("pool mutex poisoned");
                state.closed = true;
                state.creating.clear();
                let members: Vec<Member> =
                    state.members.drain().map(|(_, member)| member).collect();
                state.session_machine.clear();
                let failed: Vec<String> = state.failures.drain().map(|(id, _)| id).collect();
                (members, failed)
            };
            // Announced, not merely forgotten: a subscriber holding "machine unreachable" for a pool
            // that no longer exists would keep a row marked unreachable after the connection it
            // belonged to is gone.
            for machine_id in failed {
                self.announce_cleared_failure(&machine_id, true);
            }
            self.handlers
                .lock()
                .expect("handler mutex poisoned")
                .dial
                .clear();
            for member in members {
                drop(member.subscriptions);
                member.client.close().await;
            }
        })
    }

    fn on_close(&self, handler: CloseHandler) -> Subscription {
        let id = self.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.handlers
            .lock()
            .expect("handler mutex poisoned")
            .close
            .push((id, handler));
        self.unsubscriber(id, |handlers| &mut handlers.close)
    }

    fn transport_info(&self) -> TransportInfo {
        let infos: Vec<TransportInfo> = self
            .all_members()
            .iter()
            .map(|client| client.transport_info())
            .collect();
        TransportInfo {
            mode: if !infos.is_empty() && infos.iter().all(|info| info.mode == TransportMode::P2p) {
                TransportMode::P2p
            } else {
                TransportMode::Relay
            },
            relay_only: self.options.relay_only,
        }
    }

    /// True whenever **any** member says so, and true for an empty pool — the opposite bias to
    /// [`Self::can_receive_binary`], deliberately. That one gates a capability, where a wrong
    /// `true` hangs a read; this one gates an *attach*, where a wrong `false` is issue #181, a
    /// spawn client that never joins the room and silently discards everything typed into it. A
    /// needless attach costs one replay; a missing one costs the session. The empty case matters
    /// because a caller asks this **before** it connects, when no machine has been dialled yet.
    ///
    /// A pool of *mixed* members would make this the wrong question — the honest answer is a
    /// property of the member that owns the session, not of the pool. It is not asked that way
    /// because it cannot arise: `MultiMachineTransport` exists to reach machines over a relay, its
    /// one caller in this workspace (`kax ps`) builds every member with
    /// [`crate::relay_transport::RelayTransportClient`], and no pool is handed to
    /// `session_client::run_session` at all today. A pool that could hold a loopback member would
    /// have to answer this per session. (Raised by an independent review.)
    fn session_events_require_attach(&self) -> bool {
        let members = self.all_members();
        members.is_empty()
            || members
                .iter()
                .any(|client| client.session_events_require_attach())
    }

    /// Asked of the **member the command would be routed to**, not of the pool.
    ///
    /// The trait's default is `true`, and inheriting it here would have been a hole rather than a
    /// simplification: an attach through the pool would send immediately even when the member that
    /// has to seal it holds no key for that session, which is the silent drop the caller is asking
    /// this question to avoid. A session with no owner yet answers `false` — there is no member to
    /// carry it, so it is not ready by any reading. (Raised by an independent review.)
    fn session_scope_ready(&self, session_id: &str) -> bool {
        let machine_id = self
            .state
            .lock()
            .expect("pool mutex poisoned")
            .session_machine
            .get(session_id)
            .cloned();
        machine_id
            .and_then(|machine_id| self.member(&machine_id))
            .is_some_and(|client| client.session_scope_ready(session_id))
    }

    fn send_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) -> bool {
        self.binary_target(header)
            .is_some_and(|client| client.send_binary(header, payload))
    }

    fn on_binary(&self, handler: BinaryHandler) -> Option<Subscription> {
        let id = self.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.handlers
            .lock()
            .expect("handler mutex poisoned")
            .binary
            .push((id, handler));
        Some(self.unsubscriber(id, |handlers| &mut handlers.binary))
    }

    /// Whether an inbound binary frame can actually arrive.
    ///
    /// Conservative on purpose, the way [`Self::transport_info`] aggregates `mode`: true only when
    /// the pool holds at least one machine and *every* one of them can deliver. A mixed pool answers
    /// false because this is a transport-wide question — the caller asks before it knows which
    /// machine it will read from, and a false refuses the read immediately instead of hanging it.
    fn can_receive_binary(&self) -> Option<bool> {
        let members = self.all_members();
        Some(
            !members.is_empty()
                && members
                    .iter()
                    .all(|client| can_receive_binary_frames(client.as_ref())),
        )
    }
}

impl MultiMachineTransport {
    /// Reply only to the prompt's source. A later inventory may have changed the
    /// route learned by session id, and these commands carry no machine id.
    pub fn decide_permission_on(
        &self,
        machine_id: &str,
        decision: kax_protocol::generated::PermissionDecision,
    ) -> bool {
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        client.send(&ClientCommand::PermissionDecision(decision));
        true
    }

    /// Recovered input belongs to a specific continuation even when another
    /// machine announces the same session id while attachments are staging.
    pub fn send_input_on(
        &self,
        machine_id: &str,
        input: kax_protocol::generated::SessionInput,
    ) -> bool {
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        client.send(&ClientCommand::SessionInput(input));
        true
    }

    /// The chat list may contain the same vendor id on multiple machines.
    /// File only the copy the user reviewed.
    pub fn set_done_on(
        &self,
        machine_id: &str,
        command: kax_protocol::generated::SessionSetDone,
    ) -> bool {
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        client.send(&ClientCommand::SessionSetDone(command));
        true
    }

    /// As with filing, never fall back to another copy of the session.
    pub fn rename_session_on(
        &self,
        machine_id: &str,
        command: kax_protocol::generated::SessionRename,
    ) -> bool {
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        client.send(&ClientCommand::SessionRename(command));
        true
    }

    /// Pin question replies (including free text) to the host that asked.
    pub fn answer_question_on(
        &self,
        machine_id: &str,
        answer: kax_protocol::generated::QuestionAnswer,
    ) -> bool {
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        client.send(&ClientCommand::QuestionAnswer(answer));
        true
    }

    /// Remove one registration on a known host. The legacy command has no machine id,
    /// so using the generic send path would broadcast the removal across the fleet.
    /// A true result means dispatched; wait for project.lifecycle to confirm removal.
    pub fn remove_project_on(&self, machine_id: &str, project_id: &str) -> bool {
        use kax_protocol::generated::ProjectRemoveCmd;
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        client.send(&ClientCommand::ProjectRemoveCmd(ProjectRemoveCmd {
            project_id: project_id.to_owned(),
            r#type: ProjectRemoveCmd::TYPE.to_owned(),
        }));
        true
    }

    /// Worktree commands carry no machine ID on the wire. Pin the inventory
    /// request and header actions to the machine that owns the current chat.
    pub fn worktree_on(&self, machine_id: &str, command: &ClientCommand) -> bool {
        if !matches!(
            command,
            ClientCommand::WorktreeListCmd(_)
                | ClientCommand::WorktreeMergeCmd(_)
                | ClientCommand::WorktreeRemoveCmd(_)
                | ClientCommand::WorktreeOpenReviewCmd(_)
        ) {
            return false;
        }
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        client.send(command);
        true
    }

    /// Pin a keyboard handoff to the host whose holder the user saw.
    pub fn keyboard_on(&self, machine_id: &str, command: &ClientCommand) -> bool {
        let lease = match command {
            ClientCommand::TurnAcquire(_) | ClientCommand::TurnRelease(_) => true,
            ClientCommand::SessionTakeover(t) => t.force && !t.kill,
            _ => false,
        };
        let Some(client) = self.member(machine_id).filter(|_| lease) else {
            return false;
        };
        client.send(command);
        true
    }

    /// PTY streams have independent sequence numbers even on hosts with identical session IDs.
    pub fn agent_terminal_on(&self, machine_id: &str, command: &ClientCommand) -> bool {
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        match command {
            ClientCommand::PtyAttach(_)
            | ClientCommand::PtyDetach(_)
            | ClientCommand::PtyInput(_)
            | ClientCommand::PtyResize(_) => {}
            ClientCommand::SessionRebind(r)
                if !r.interrupt
                    && r.accept_tier == kax_protocol::generated::RebindTier::T1
                    && r.to.mode == Some(kax_protocol::generated::SessionMode::Pty)
                    && r.to.restart.is_none()
                    && r.to.model.is_none()
                    && r.to.profile_id.is_none()
                    && r.to.mcp_servers.is_none()
                    && r.to.endpoint.is_none()
                    && r.to.permission_mode.is_none()
                    && r.to.vendor.is_none()
                    && r.to.cols.is_none()
                    && r.to.rows.is_none() => {}
            _ => return false,
        }
        client.send(command);
        true
    }

    /// Hand a new chat to its selected, initialized link. A successful handoff
    /// still requires a daemon response before the draft can be cleared.
    pub fn dispatch_spawn(&self, command: &ClientCommand) -> bool {
        let ClientCommand::SessionSpawn(spawn) = command else {
            return false;
        };
        let client = {
            let state = self.state.lock().expect("pool mutex poisoned");
            let Some(member) = state.members.get(&spawn.machine_id).filter(|m| m.ready) else {
                return false;
            };
            Arc::clone(&member.client)
        };
        client.try_send_spawn(command)
    }

    /// Project IDs can collide across hosts. Recheck only the selected checkout.
    pub fn reconnect_project_on(&self, machine_id: &str, project_id: &str) -> bool {
        use kax_protocol::generated::ProjectReconnectCmd;
        let Some(client) = self.member(machine_id) else {
            return false;
        };
        client.send(&ClientCommand::ProjectReconnectCmd(ProjectReconnectCmd {
            project_id: project_id.to_owned(),
            r#type: ProjectReconnectCmd::TYPE.to_owned(),
        }));
        true
    }

    fn send_to(&self, machine_id: &str, command: &ClientCommand) {
        if let Some(client) = self.member(machine_id) {
            client.send(command);
        }
    }
}
