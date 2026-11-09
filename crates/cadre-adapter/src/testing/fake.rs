//! `testing/fake.ts`, for a daemon that runs in **another process**.
//!
//! # What this is for
//!
//! The GUI's end-to-end suites drive the real client against a real daemon with no vendor CLI
//! installed. In TypeScript that works because the daemon is a library: the test constructs a
//! `FakeAdapter` with a list of scripted events, registers it, and afterwards reads `sent` and
//! `decisions` straight off the object. Every one of those steps is an in-process reference.
//!
//! A Rust `cadred` is a *process*. Nothing can hand it a JavaScript object, and nothing can read a
//! field off an adapter living behind a socket. So the same double is expressed as two files:
//!
//! - a **config** file, named by `CADRE_FAKE_ADAPTER`, which carries the four options of
//!   `FakeAdapterOptions` ([`FakeAdapterConfig`]);
//! - an **observation** file, named *by that config*, which the adapter appends a line to for
//!   every input and every decision it receives ([`FakeObservation`]).
//!
//! # Why the observations are an append-only JSONL file
//!
//! The alternative was one JSON document rewritten on every event. It is worse in a way that
//! shows up only intermittently: a rewrite truncates before it writes, so a test polling the file
//! while the daemon is running has a window in which it reads an empty or half-written document
//! and concludes — correctly, for that instant — that nothing was sent. An append preserves order
//! and duplicates for free and lets a reader tail it.
//!
//! **The rule that makes it race-free is on the reader, and it is not optional.** A record is
//! appended as one buffer ending in `\n`; a reader must therefore split on `\n` and **discard the
//! final chunk unless the file ended in a newline**, because that chunk is the only one that can
//! be a half-written record. [`FakeObservation::read`] does exactly that (over *bytes*, so a
//! partial multi-byte character cannot fail the read either), and a TypeScript reader must do the
//! same:
//!
//! ```text
//! const text = await readFile(path, "utf8");
//! const lines = text.split("\n");
//! lines.pop();                      // "" if complete, a partial record if not
//! const records = lines.map((l) => JSON.parse(l));
//! ```
//!
//! # One daemon per observation file, and a fresh path per run
//!
//! The file is **truncated when the config is loaded**, so a re-run against the same path cannot
//! read the previous run's records as this one's. That is a convenience, not a synchronisation
//! primitive: between the harness starting a daemon and that daemon reaching
//! [`FakeAdapterConfig::load`] the old file is still on disk, so a harness that polls immediately
//! should use a **fresh path per run** and wait for this run's `start` record before asserting.
//! Two daemons sharing one config is unsupported for the same reason — each would truncate the
//! other and both would count from `seq: 1`.
//!
//! # The one deliberate divergence from the TypeScript
//!
//! `respondPermissionError` throws *before* `decisions.push`, so a refused decision is absent from
//! `decisions`. That is faithfully kept — a `decision` record is written only for a decision the
//! agent accepted — but an out-of-process test that can only see a file would then be unable to
//! tell "the decision never arrived" from "the decision arrived and was refused". So a refusal
//! writes a **`decisionRefused`** record instead: a reader filtering on `type == "decision"`
//! reproduces the TypeScript's `decisions` array exactly, and one that wants the refusal can see
//! it.
//!
//! # Why the gate is not here
//!
//! This module is compiled into every build (see [`super`]). What must be impossible by accident
//! is *registration*, and that decision belongs to the composition root — `cadred`'s
//! `create_adapter_registry`, which is where the reasoning for the gate is written down.
//!
//! **Nothing here reads the environment.** [`FAKE_ADAPTER_ENV`] is a name this module publishes
//! and never consults; the only way to reach a [`FakeAdapter`] is for a caller to hand
//! [`FakeAdapterConfig::load`] a path it chose. A convenience `from_env` existed briefly and was
//! removed for exactly that reason: with one, two places would decide whether a build may
//! fabricate agent output, and a gate with two doors is a gate.

use cadre_protocol::lifecycle::InterruptOutcome;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cadre_protocol::generated::{EventKind, SessionMode, Vendor};
use serde_json::Value;

use crate::queue::{channel, EventSink, Events};
use crate::types::{
    AdapterCapabilities, AdapterError, AgentAdapter, AgentSession, ApprovalDecider, ApprovalScope,
    NormalizedEvent, SpawnOptions,
};

/// The variable that names the config file. Set it and a `cadred` **built to allow it** registers
/// a fabricating adapter in place of the real one for that vendor; leave it unset and nothing in
/// this module runs.
pub const FAKE_ADAPTER_ENV: &str = "CADRE_FAKE_ADAPTER";

/// One scripted event, exactly the shape a real one has.
///
/// `kind` is [`EventKind`] rather than a string, so a script naming an event this protocol does
/// not have is refused when the config is *loaded* rather than producing a session that silently
/// emits nothing. `data` stays a `Value` for the reason [`NormalizedEvent::data`] does.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptedEvent {
    pub kind: EventKind,
    /// Absent is `null`, not `{}` — the same thing a real event carries when its normalizer had no
    /// payload, so a script cannot accidentally describe a shape no adapter produces.
    #[serde(default)]
    pub data: Value,
}

impl From<&ScriptedEvent> for NormalizedEvent {
    fn from(event: &ScriptedEvent) -> Self {
        Self::new(event.kind, event.data.clone())
    }
}

/// A terminal that prints one thing and remembers its size.
///
/// Everything here is the smallest shape that makes a `pty` binding *observable* from outside the
/// daemon: bytes on the screen prove the terminal view was reached, and the size proves the geometry
/// the client measured travelled all the way to the adapter rather than only onto the wire.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FakePtyConfig {
    /// Written to every subscriber once, shortly after `start`. `\r\n` is *not* appended: a
    /// terminal is bytes, and a test that wants a line ending says so.
    #[serde(default)]
    pub output: String,
    /// The pid the channel reports. A number rather than this process's, because a `pty` summary
    /// carries it and a test asserting on it should not have to ask the daemon what it is.
    #[serde(default)]
    pub pid: Option<u32>,
}

/// The channel itself.
///
/// `cols`/`rows` are **read from mutable state**, never cached, because the terminal follows the
/// pane: the view measures itself, sends `pty.resize`, and the daemon re-broadcasts a snapshot built
/// from these two. A channel reporting the size it was spawned at would letterbox every viewer
/// against a geometry the child no longer has — the same reason the real `node-pty` channel reads
/// them live.
struct FakePtyChannel {
    size: Mutex<(u16, u16)>,
    pid: u32,
    written: Mutex<Vec<u8>>,
    /// Keyed rather than a `Vec`, so a dropped [`Subscription`] can actually remove one, and behind
    /// an `Arc` so the unsubscribe closure can hold the map without holding the channel. A fake
    /// whose listeners only ever accumulate would keep delivering a rebound session's bytes to the
    /// bridge that was detached from it — quietly, and only in whichever test rebinds.
    listeners: Arc<Mutex<std::collections::BTreeMap<u64, Arc<crate::types::DataListener>>>>,
    next_listener: Mutex<u64>,
    /// Output waiting for somebody to hear it. See [`FakePtyChannel::on_data`].
    pending: Mutex<Vec<u8>>,
}

// Hand-written because a `DataListener` is a boxed closure and closures are not `Debug`, and
// `PtyChannel` requires it — the same reason `cadre_shell`'s own test pty writes one.
impl std::fmt::Debug for FakePtyChannel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakePtyChannel")
            .field(
                "size",
                &*self
                    .size
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            )
            .field("pid", &self.pid)
            .finish()
    }
}

impl crate::types::PtyChannel for FakePtyChannel {
    fn cols(&self) -> u16 {
        self.size
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .0
    }

    fn rows(&self) -> u16 {
        self.size
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .1
    }

    fn pid(&self) -> u32 {
        self.pid
    }

    /// Subscribe — and **flush whatever was produced before anybody was listening**.
    ///
    /// A real terminal's first bytes race the daemon's subscription and the loser is simply lost;
    /// a fake that lost them would be a test that fails on a slow machine and passes on a fast one.
    /// The first byte here is deterministic instead: it is delivered to whoever subscribes,
    /// whenever that happens. That removes the only timing guess in this double.
    fn on_data(&self, listener: crate::types::DataListener) -> crate::types::Subscription {
        let listener = Arc::new(listener);
        let id = {
            let mut next = self
                .next_listener
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *next += 1;
            *next
        };
        self.listeners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id, Arc::clone(&listener));
        let waiting = std::mem::take(
            &mut *self
                .pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        if !waiting.is_empty() {
            listener(&waiting);
        }
        // Removal, not a no-op: see the `listeners` field.
        let listeners = Arc::clone(&self.listeners);
        crate::types::Subscription::new(move || {
            listeners
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&id);
        })
    }

    fn write(&self, data: &[u8]) -> bool {
        self.written
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend_from_slice(data);
        true
    }

    fn resize(&self, cols: u16, rows: u16) -> bool {
        *self
            .size
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = (cols, rows);
        true
    }
}

impl FakePtyChannel {
    /// Deliver `chunk`, or **hold it until somebody subscribes**. See [`Self::on_data`].
    fn emit(&self, chunk: &[u8]) {
        let listeners: Vec<Arc<crate::types::DataListener>> = self
            .listeners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .map(Arc::clone)
            .collect();
        if listeners.is_empty() {
            self.pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .extend_from_slice(chunk);
            return;
        }
        for listener in listeners {
            listener(chunk);
        }
    }
}

/// `FakeAdapterOptions`, as a file.
///
/// Field names are the TypeScript's, `camelCase`, because the party writing this file is a
/// TypeScript test. Unknown keys are **refused** rather than ignored: a `keep_open` typed where
/// `keepOpen` was meant would otherwise read as `false`, and the resulting stream-closes-instantly
/// fixture is precisely the one `keepOpen` exists to avoid — a failure that looks like a daemon
/// bug rather than a typo.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FakeAdapterConfig {
    /// Events pushed onto the session's queue, in order, before `start` returns.
    #[serde(default)]
    pub scripted: Vec<ScriptedEvent>,
    /// Keep the stream open until `stop()` instead of closing it after the scripted events.
    ///
    /// **A test that answers a permission request needs this true.** Closing the stream is how an
    /// agent says it is gone, and the daemon retires every question a departed agent was holding —
    /// so a fake that closes on the same tick as its scripted `permission_request` has that request
    /// withdrawn before anyone can answer it. Verbatim the reasoning in `FakeAdapterOptions`.
    #[serde(default)]
    pub keep_open: bool,
    /// Close the stream of the **first** session this adapter starts, and keep every later one open.
    ///
    /// The shape of a conversation that finished earlier and is written in again: the spawn ends at
    /// once, so the session is `dead` (which is what `session.setDone` requires, design D4), and the
    /// awakening a message then performs is a second `start` that stays alive to take the message.
    /// Neither `keepOpen` value can express that -- `false` leaves the awakening dead too, and
    /// `true` never lets the first session end. Ignored when `keepOpen` is set.
    #[serde(default)]
    pub end_first_start: bool,
    /// Make `respondPermission` reject with this message. See the module header for how a refusal
    /// is observed.
    #[serde(default)]
    pub respond_permission_error: Option<String>,
    /// Claim [`AgentSession::session_scoped_approvals`]. Off by default, which is the majority
    /// truth: the daemon refuses a `scope: "session"` decision for every agent that cannot persist
    /// a rule.
    #[serde(default)]
    pub session_scoped_approvals: bool,
    /// Where to append [`FakeObservation`] records. Absent means the adapter observes nothing,
    /// which is what a test driving only the event stream wants.
    ///
    /// Relative paths are resolved against the daemon's working directory, which a test has no
    /// reason to know — pass an absolute one.
    #[serde(default)]
    pub observations: Option<PathBuf>,
    /// Stand in for the **`pty`** driver rather than the `sdk` one.
    ///
    /// Absent — the default — the fake is `sdk`, and that default is load-bearing: `pty` mode is
    /// resolved by *mode*, so an adapter that claimed it without a [`PtyChannel`] would hand a
    /// rebind a session advertising a terminal that does not exist. Present, the channel exists,
    /// and the fake takes the pty adapter's id instead so a `mode: "pty"` spawn resolves to it and
    /// the real `claude-pty` is gone from the registry — exactly as the `sdk` fake replaces
    /// `claude`.
    ///
    /// One fake serves one mode. A test needing both spawns two daemons, which is what "one daemon
    /// per observation file" already implies.
    #[serde(default)]
    pub pty: Option<FakePtyConfig>,
    /// Which vendor this fake stands in for. Defaults to `claude`, matching the TypeScript's
    /// `vendor = "claude"`.
    ///
    /// It decides the registered id too, and that is the whole of how the daemon resolves it: the
    /// fake registers under the vendor's *default* adapter id, replacing the real driver in place.
    /// A `session.spawn` naming no adapter therefore lands on it, which is what the TypeScript
    /// achieves by wrapping the fake as `{ id: "claude", … }`.
    #[serde(default)]
    pub vendor: Option<Vendor>,
}

impl FakeAdapterConfig {
    /// Read and validate a config file, preparing its observation file.
    ///
    /// # Errors
    ///
    /// The file cannot be read, is not JSON, carries a key or an `EventKind` this build does not
    /// know, or names an observation path that cannot be created. Every one of those is a mistake
    /// in the *test harness*, and the message says which.
    pub fn load(path: &Path) -> Result<Self, String> {
        let text = std::fs::read_to_string(path).map_err(|e| {
            format!(
                "{FAKE_ADAPTER_ENV}={} could not be read: {e}",
                path.display()
            )
        })?;
        let config: Self = serde_json::from_str(&text).map_err(|e| {
            format!(
                "{FAKE_ADAPTER_ENV}={} is not a valid fake-adapter config: {e}",
                path.display()
            )
        })?;
        // Refused here rather than at registration, so the message names the *file*. A fake that
        // shadows no real driver is not a double: it would add a `(vendor, mode)` pair the shipping
        // daemon does not have, and the test built on it would be asserting against a machine
        // nobody runs.
        if default_adapter_id_for(config.vendor(), config.mode()).is_none() {
            return Err(format!(
                "there is no {:?}/{:?} driver for this fake to stand in for",
                config.vendor(),
                config.mode()
            ));
        }
        if let Some(observations) = &config.observations {
            // Emptying a path someone else's file happens to be at is the one destructive thing
            // this type does, so it is fenced before it is done: an existing file is only truncated
            // when its contents are *already* observations. A `"observations": "src/main.rs"` typo
            // — or the config's own path, whose lines never parse as records — is refused with the
            // path in the message rather than silently erased.
            if let Ok(existing) = std::fs::read(observations) {
                let is_ours = existing
                    .split(|b| *b == b'\n')
                    .filter(|line| !line.is_empty())
                    .all(|line| serde_json::from_slice::<FakeObservation>(line).is_ok());
                if !is_ours {
                    return Err(format!(
                        "refusing to empty {}: it already exists and is not an observation file. \
                         Point `observations` at a path of its own.",
                        observations.display()
                    ));
                }
            }
            // Created and emptied here rather than on first write: a test that polls the file must
            // be able to tell "nothing recorded yet" from "the path was wrong", and a file that
            // only appears once something is sent makes those two identical.
            if let Some(parent) = observations.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        format!(
                            "the observation directory {} could not be created: {e}",
                            parent.display()
                        )
                    })?;
                }
            }
            std::fs::write(observations, b"").map_err(|e| {
                format!(
                    "the observation file {} could not be created: {e}",
                    observations.display()
                )
            })?;
        }
        Ok(config)
    }

    #[must_use]
    pub fn vendor(&self) -> Vendor {
        self.vendor.unwrap_or(Vendor::Claude)
    }

    /// Which driver this fake stands in for.
    ///
    /// `pty` when a [`FakePtyConfig`] was supplied; otherwise **the vendor's own mode**, read from
    /// `cadre_protocol::binding::vendor_modes` rather than assumed to be `sdk`. Gemini is why: it
    /// has an ACP driver and no `sdk` one, so a hardcoded `sdk` would make every Gemini fake stand
    /// in for a driver that does not exist and panic in [`FakeAdapter::new`].
    ///
    /// `sdk` remains the answer for a vendor whose table lists it, so no existing fake moves.
    #[must_use]
    pub fn mode(&self) -> SessionMode {
        if self.pty.is_some() {
            return SessionMode::Pty;
        }
        let modes = cadre_protocol::binding::vendor_modes(self.vendor());
        if modes.contains(&SessionMode::Sdk) {
            SessionMode::Sdk
        } else {
            // One entry, by construction of the table; `Sdk` is a last resort that keeps this
            // total rather than a claim about any vendor.
            modes.first().copied().unwrap_or(SessionMode::Sdk)
        }
    }
}

/// Who made a decision, as the observation file carries them.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedDecider {
    pub user_id: String,
    pub name: String,
}

/// One line of the observation file.
///
/// `seq` is 1-based and monotonic across every record of one daemon run, so a reader can assert
/// *ordering* between an input and a decision — which two separate arrays could not express, and
/// which is the thing a "did the approval reach the agent before the next turn" test is made of.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum FakeObservation {
    /// A session started. Present so a test can tell "spawn never reached the adapter" from
    /// "spawn reached it and nothing was sent afterwards".
    ///
    /// `cols`/`rows` are the geometry the *adapter* was asked for, and they are here rather than
    /// left to the wire for a specific reason: a `pty` spawn's size is decided by the client, typed
    /// on `SpawnOptions`, and threaded through the daemon — so a request that carried it and an
    /// adapter that received it are two different claims. Absent for an `sdk` spawn, which has no
    /// terminal to size.
    #[serde(rename_all = "camelCase")]
    Start {
        seq: u64,
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cols: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rows: Option<u16>,
    },
    /// `sent` — an input the daemon delivered.
    #[serde(rename_all = "camelCase")]
    Sent { seq: u64, text: String },
    /// `decisions` — a permission answer the agent **accepted**.
    #[serde(rename_all = "camelCase")]
    Decision {
        seq: u64,
        request_id: String,
        /// `"allow"` or `"deny"`, the strings the TypeScript records.
        decision: String,
        /// `"once"` or `"session"`.
        scope: String,
        by: Option<ObservedDecider>,
    },
    /// A permission answer refused because `respondPermissionError` was configured. Not part of
    /// `decisions`; see the module header.
    #[serde(rename_all = "camelCase")]
    DecisionRefused {
        seq: u64,
        request_id: String,
        decision: String,
        scope: String,
        error: String,
    },
    #[serde(rename_all = "camelCase")]
    Stop { seq: u64 },
}

impl FakeObservation {
    /// The record's position in the run, for a reader that only wants to sort.
    #[must_use]
    pub fn seq(&self) -> u64 {
        match self {
            Self::Start { seq, .. }
            | Self::Sent { seq, .. }
            | Self::Decision { seq, .. }
            | Self::DecisionRefused { seq, .. }
            | Self::Stop { seq } => *seq,
        }
    }

    /// Parse an observation file, safely against a daemon still writing it.
    ///
    /// **Only newline-terminated records are returned.** The bytes after the last `\n` are dropped
    /// unread, because they are the one thing that can be half a record — which is the whole of
    /// what makes polling this file race-free (see the module header). Read as *bytes* rather than
    /// as a string for the same reason: catching the file mid-way through a multi-byte character
    /// would otherwise fail the read outright, turning a rare interleaving into a flaky test.
    ///
    /// A line that is complete but does not parse is dropped too, and that is a deliberate second
    /// choice: the only way to produce one is to point two writers at one file, and refusing the
    /// whole read would hide every record the run *did* make.
    ///
    /// # Errors
    ///
    /// Only the read itself: a missing file means the config never named one (or the daemon never
    /// loaded it), which a caller has to be able to distinguish from an empty run.
    pub fn read(path: &Path) -> std::io::Result<Vec<Self>> {
        let bytes = std::fs::read(path)?;
        let complete = match bytes.iter().rposition(|b| *b == b'\n') {
            Some(last) => &bytes[..=last],
            None => return Ok(Vec::new()),
        };
        Ok(complete
            .split(|b| *b == b'\n')
            .filter(|line| !line.is_empty())
            .filter_map(|line| serde_json::from_slice(line).ok())
            .collect())
    }
}

/// The append-only record, shared by every session one fake adapter starts.
#[derive(Debug)]
struct Observer {
    path: Option<PathBuf>,
    /// One lock over the sequence *and* the write, so two threads can never take numbers in one
    /// order and land lines in another — which would make the ordering `seq` exists to prove a
    /// coin flip.
    state: Mutex<ObserverState>,
}

#[derive(Debug, Default)]
struct ObserverState {
    seq: u64,
    records: Vec<FakeObservation>,
}

impl Observer {
    fn new(path: Option<PathBuf>) -> Self {
        Self {
            path,
            state: Mutex::new(ObserverState::default()),
        }
    }

    /// Record one event. `make` receives the sequence number so the caller does not have to reach
    /// back into the lock for it.
    ///
    /// # Why this writes synchronously, from inside an `async fn`, holding a lock
    ///
    /// All three are deliberate and they are one decision. The property an out-of-process test
    /// needs is that **the record is on disk by the time the call the daemon made has returned** —
    /// that is what lets a harness answer a permission request and then read the file, rather than
    /// poll it hoping. Handing the write to a background task would make the file lag the call by
    /// an unbounded amount, which is exactly the flakiness the JSONL choice exists to remove. The
    /// lock spans the write for the matching reason: the sequence number and the line's position
    /// in the file must agree, and two threads numbering outside it could land their lines in the
    /// other order.
    ///
    /// The cost is a blocking `write` on a runtime worker. It is a few hundred bytes appended to a
    /// local file the *test* chose, at conversation rate, in a build that already refuses to run
    /// for real work — so the usual objection ("never block an async worker") is priced and taken.
    /// A harness that pointed `observations` at a FIFO or a dead network share would stall the
    /// session; don't.
    fn record(&self, make: impl FnOnce(u64) -> FakeObservation) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.seq += 1;
        let record = make(state.seq);
        if let Some(path) = &self.path {
            match serde_json::to_string(&record) {
                Ok(line) => {
                    let written = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(path)
                        .and_then(|mut file| file.write_all(format!("{line}\n").as_bytes()));
                    if let Err(e) = written {
                        // Loud rather than silent: a test whose observations vanish would otherwise
                        // spend its budget looking at the daemon.
                        eprintln!("fake adapter: could not append to {}: {e}", path.display());
                    }
                }
                Err(e) => eprintln!("fake adapter: could not encode an observation: {e}"),
            }
        }
        state.records.push(record);
    }

    fn records(&self) -> Vec<FakeObservation> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .records
            .clone()
    }
}

/// A session that fabricates nothing further: everything it will ever emit was pushed before
/// `start` returned.
#[derive(Debug)]
pub struct FakeSession {
    sink: EventSink,
    exit: tokio::sync::watch::Sender<bool>,
    respond_permission_error: Option<String>,
    session_scoped_approvals: bool,
    observer: Arc<Observer>,
    pty: Option<Arc<FakePtyChannel>>,
}

#[async_trait]
impl AgentSession for FakeSession {
    async fn send(&self, text: &str) -> Result<(), AdapterError> {
        let text = text.to_string();
        self.observer
            .record(|seq| FakeObservation::Sent { seq, text });
        Ok(())
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        allow: bool,
        scope: ApprovalScope,
        by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError> {
        let request_id = request_id.to_string();
        let decision = if allow { "allow" } else { "deny" }.to_string();
        let scope = match scope {
            ApprovalScope::Once => "once",
            ApprovalScope::Session => "session",
        }
        .to_string();
        if let Some(error) = &self.respond_permission_error {
            let error = error.clone();
            self.observer
                .record(|seq| FakeObservation::DecisionRefused {
                    seq,
                    request_id,
                    decision,
                    scope,
                    error: error.clone(),
                });
            return Err(AdapterError::Other(error));
        }
        let by = by.map(|d| ObservedDecider {
            user_id: d.user_id.clone(),
            name: d.name.clone(),
        });
        self.observer.record(|seq| FakeObservation::Decision {
            seq,
            request_id,
            decision,
            scope,
            by,
        });
        Ok(())
    }

    async fn interrupt(&self) -> Result<InterruptOutcome, AdapterError> {
        // Scripted output has no foreground task to cancel.
        Ok(InterruptOutcome::Confirmed)
    }

    async fn wait_for_exit(&self) -> Result<(), AdapterError> {
        let mut exit = self.exit.subscribe();
        while !*exit.borrow_and_update() {
            exit.changed()
                .await
                .map_err(|_| AdapterError::Other("fake reaper lost".into()))?;
        }
        Ok(())
    }

    async fn stop(&self) -> Result<(), AdapterError> {
        self.observer.record(|seq| FakeObservation::Stop { seq });
        self.sink.close();
        self.exit.send_replace(true);
        Ok(())
    }

    fn session_scoped_approvals(&self) -> bool {
        self.session_scoped_approvals
    }

    fn pty(&self) -> Option<Arc<dyn crate::types::PtyChannel>> {
        self.pty
            .clone()
            .map(|channel| channel as Arc<dyn crate::types::PtyChannel>)
    }
}

/// The scriptable double itself.
///
/// One adapter per daemon, holding one [`Observer`] shared by every session it starts — so a
/// rebind's second session appends to the same file as the first, in one sequence.
#[derive(Debug)]
pub struct FakeAdapter {
    config: FakeAdapterConfig,
    observer: Arc<Observer>,
    /// How many sessions this adapter has started, for [`FakeAdapterConfig::end_first_start`].
    starts: std::sync::atomic::AtomicUsize,
}

impl FakeAdapter {
    /// # Panics
    ///
    /// If the config names a `(vendor, mode)` pair with no real driver to stand in for. That is the
    /// same rule [`FakeAdapterConfig::load`] enforces, checked again here because **this
    /// constructor is public and does not go through `load`**: a Rust caller writing
    /// `FakeAdapterConfig { vendor: Codex, pty: Some(..), .. }` by hand would otherwise reach
    /// [`AgentAdapter::id`] and panic there instead, several frames from the mistake. A fake that
    /// shadows nothing is not a double — see `default_adapter_id_for`.
    #[must_use]
    pub fn new(config: FakeAdapterConfig) -> Self {
        assert!(
            default_adapter_id_for(config.vendor(), config.mode()).is_some(),
            "there is no {:?}/{:?} driver for this fake to stand in for",
            config.vendor(),
            config.mode()
        );
        let observer = Arc::new(Observer::new(config.observations.clone()));
        Self {
            config,
            observer,
            starts: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    /// Everything recorded so far, in order — the in-process reading of the observation file, for
    /// a test that lives in this workspace and does not need one.
    #[must_use]
    pub fn observations(&self) -> Vec<FakeObservation> {
        self.observer.records()
    }

    /// `sent` — the inputs the daemon delivered, in order.
    #[must_use]
    pub fn sent(&self) -> Vec<String> {
        self.observations()
            .into_iter()
            .filter_map(|o| match o {
                FakeObservation::Sent { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    /// `decisions` — `(requestId, decision, scope)` for every **accepted** answer, in order.
    #[must_use]
    pub fn decisions(&self) -> Vec<(String, String, String)> {
        self.observations()
            .into_iter()
            .filter_map(|o| match o {
                FakeObservation::Decision {
                    request_id,
                    decision,
                    scope,
                    ..
                } => Some((request_id, decision, scope)),
                _ => None,
            })
            .collect()
    }

    #[must_use]
    pub fn config(&self) -> &FakeAdapterConfig {
        &self.config
    }
}

/// The id the fake registers under: the vendor's **default** adapter id.
///
/// Not a configurable string, and that is the point. `AdapterRegistry::resolve` falls back to a
/// per-vendor default id when a `session.spawn` names no adapter, and `register` replaces an
/// existing id *in place*. Taking the default id therefore does two things at once: the fake
/// becomes what an unqualified spawn resolves to, and the real driver it shadows is *gone* from
/// the registry rather than sitting behind it waiting to be selected by name.
///
/// Kept in step with `cadre_daemon::registry`'s own table by
/// `the_fake_takes_the_id_a_default_spawn_resolves_to` in `cadred`.
///
/// `mode` picks which driver is being replaced. `Sdk` is the vendor default a spawn naming no
/// adapter resolves to; `Pty` is the id `resolve_for_mode(vendor, Pty, None)` finds; `Acp` is the
/// ACP client driver's.
///
/// **This answers "what is that driver called", not "is it registered here"**, and D9 made the
/// difference matter. `claude-pty` still has an entry because the driver still exists — the
/// Preview gate removes it from `cadred`'s registration list, not from the tree — so a test that
/// builds its own registry can still stand a fake in for it. What a `pty` fake will *not* do is
/// shadow anything in the default registry, because nothing is there to shadow.
///
/// Read off the provider descriptor's session drivers (`cadre_protocol::providers`), gated ones
/// included. Every pair with no driver there answers "nothing to stand in for" rather than being
/// silently treated as `sdk`: Codex has no PTY driver (§5.3), Gemini has no `sdk` driver (its whole
/// driver is the ACP one) and no PTY one, and the two native vendors have no `acp` driver (D2 keeps
/// them native).
#[must_use]
pub fn default_adapter_id_for(vendor: Vendor, mode: SessionMode) -> Option<&'static str> {
    cadre_protocol::providers::descriptor(vendor).session_driver(mode)
}

/// The default id for a vendor, which is what a spawn naming no adapter resolves to.
///
/// **Not "the `sdk` id" any more, and the difference is D11's.** Every vendor used to have an
/// `sdk` driver, so this could name the mode; `gemini` has only an ACP one, so the mode has to be
/// read off the vendor's own table instead of assumed. Answering `sdk` for it would have handed
/// back `None` and panicked.
#[must_use]
pub fn default_adapter_id(vendor: Vendor) -> &'static str {
    cadre_protocol::binding::vendor_modes(vendor)
        .iter()
        .find_map(|mode| default_adapter_id_for(vendor, *mode))
        .expect("every vendor has a driver in the mode its own table names")
}

#[async_trait]
impl AgentAdapter for FakeAdapter {
    fn id(&self) -> &'static str {
        // The `expect` is unreachable: [`FakeAdapterConfig::load`] refuses a `(vendor, mode)` pair
        // with no driver to replace, which is the only way this could be `None`.
        default_adapter_id_for(self.config.vendor(), self.config.mode())
            .expect("the config was validated when it was loaded")
    }

    fn vendor(&self) -> Vendor {
        self.config.vendor()
    }

    fn capabilities(&self) -> AdapterCapabilities {
        // The mode is claimed **only when there is a `PtyChannel` behind it**: `pty` is resolved by
        // mode rather than by id, so an adapter claiming it without a channel would hand a rebind a
        // session advertising a terminal that does not exist.
        //
        // `interactive_approvals` follows the driver being replaced rather than being a constant.
        // The real `ClaudePtyAdapter` declares `false` because the TUI owns its own prompt and no
        // `permission_request` is produced in that mode (§8.1); a fake claiming otherwise would put
        // an approval path in front of a client that the shipping daemon does not.
        match self.config.mode() {
            SessionMode::Pty => AdapterCapabilities {
                interactive_approvals: false,
                mode: Some(SessionMode::Pty),
            },
            // `Acp` **does** reach here now: `mode()` reads the vendor's own table, and Gemini's
            // only mode is `acp`. It shares the `sdk` arm's `interactive_approvals` because the
            // real ACP driver declares the same — the agent asks and a human answers — but the
            // *mode* must be reported as the mode this fake stands in for, or `resolve_for_mode`
            // finds nothing and the fake shadows a driver nobody can reach.
            mode @ (SessionMode::Sdk | SessionMode::Acp) => AdapterCapabilities {
                interactive_approvals: true,
                mode: Some(mode),
            },
        }
    }

    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError> {
        let (sink, events) = channel();
        for event in &self.config.scripted {
            sink.push(NormalizedEvent::from(event));
        }
        let first = self
            .starts
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            == 0;
        let keep_open = self.config.keep_open || (self.config.end_first_start && !first);
        if !keep_open {
            sink.close();
        }
        let cwd = opts.cwd.clone();
        let (cols, rows) = (opts.cols, opts.rows);
        self.observer.record(|seq| FakeObservation::Start {
            seq,
            cwd,
            cols,
            rows,
        });
        let pty = self.config.pty.as_ref().map(|config| {
            let channel = Arc::new(FakePtyChannel {
                // 80x24 for a caller that named no size — a terminal with no opinion — and never
                // `0`, which would describe a screen one column wide.
                size: Mutex::new((
                    opts.cols.unwrap_or(80).max(1),
                    opts.rows.unwrap_or(24).max(1),
                )),
                pid: config.pid.unwrap_or(4242),
                written: Mutex::new(Vec::new()),
                listeners: Arc::new(Mutex::new(std::collections::BTreeMap::new())),
                next_listener: Mutex::new(0),
                pending: Mutex::new(Vec::new()),
            });
            // Emitted **now**, and held until the daemon subscribes. The daemon builds its binding
            // after `start` returns, so nothing is listening yet — and a timer chosen to be "long
            // enough" would be a race whose losing side is a terminal that comes up blank for a
            // reason no assertion could name. `emit` buffers instead, so the first bytes are
            // delivered to whoever subscribes, whenever that is.
            if !config.output.is_empty() {
                channel.emit(config.output.as_bytes());
            }
            channel
        });
        let session = FakeSession {
            sink,
            exit: tokio::sync::watch::channel(!keep_open).0,
            respond_permission_error: self.config.respond_permission_error.clone(),
            session_scoped_approvals: self.config.session_scoped_approvals,
            observer: Arc::clone(&self.observer),
            pty,
        };
        Ok((Box::new(session), events))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_config(dir: &Path, body: Value) -> PathBuf {
        let path = dir.join("fake.json");
        std::fs::write(&path, serde_json::to_string_pretty(&body).unwrap()).unwrap();
        path
    }

    #[tokio::test]
    async fn the_scripted_events_arrive_in_order_and_the_stream_then_closes() {
        let adapter = FakeAdapter::new(FakeAdapterConfig {
            scripted: vec![
                ScriptedEvent {
                    kind: EventKind::AssistantText,
                    data: json!({ "text": "pong" }),
                },
                ScriptedEvent {
                    kind: EventKind::PermissionRequest,
                    data: json!({ "requestId": "r-1", "tool": "Bash", "input": {} }),
                },
            ],
            ..FakeAdapterConfig::default()
        });
        let (_session, mut events) = adapter
            .start(SpawnOptions::new("/tmp"))
            .await
            .expect("started");
        let first = events.recv().await.expect("first event");
        assert_eq!(first.kind, EventKind::AssistantText);
        assert_eq!(first.data, json!({ "text": "pong" }));
        let second = events.recv().await.expect("second event");
        assert_eq!(second.kind, EventKind::PermissionRequest);
        // `keepOpen` defaulted off, so the stream ends by itself — the fixture that models a CLI
        // which exited. Bounded rather than awaited: a regression that stopped closing would
        // otherwise hang this test forever instead of failing it, and a suite that hangs reports
        // nothing at all.
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .expect("the stream never ended, so nothing said the agent had gone");
        assert!(ended.is_none(), "an unscripted event arrived: {ended:?}");
    }

    #[tokio::test]
    async fn keep_open_holds_the_stream_until_stop() {
        let adapter = FakeAdapter::new(FakeAdapterConfig {
            scripted: vec![ScriptedEvent {
                kind: EventKind::PermissionRequest,
                data: json!({ "requestId": "r-1", "tool": "Bash" }),
            }],
            keep_open: true,
            ..FakeAdapterConfig::default()
        });
        let (session, mut events) = adapter
            .start(SpawnOptions::new("/tmp"))
            .await
            .expect("started");
        assert_eq!(
            events.recv().await.expect("scripted").kind,
            EventKind::PermissionRequest
        );
        // Nothing further is scripted, and yet the stream is *not* over: this is the difference
        // between an agent that is idle and one that has left.
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), events.recv())
                .await
                .is_err(),
            "the stream ended while keepOpen was set"
        );
        session.stop().await.expect("stopped");
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .expect("stop did not end the stream");
        assert!(
            ended.is_none(),
            "an unscripted event arrived after stop: {ended:?}"
        );
    }

    #[tokio::test]
    async fn end_first_start_ends_the_spawn_and_keeps_the_awakening_open() {
        let adapter = FakeAdapter::new(FakeAdapterConfig {
            end_first_start: true,
            ..FakeAdapterConfig::default()
        });
        let (_first, mut first_events) = adapter
            .start(SpawnOptions::new("/tmp"))
            .await
            .expect("started");
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), first_events.recv())
            .await
            .expect("the first stream did not end");
        assert!(ended.is_none(), "the first session's stream closes at once");

        let (second, mut second_events) = adapter
            .start(SpawnOptions::new("/tmp"))
            .await
            .expect("started again");
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), second_events.recv())
                .await
                .is_err(),
            "the second session's stream stays open"
        );
        second.stop().await.expect("stopped");
    }

    #[tokio::test]
    async fn respond_permission_error_rejects_and_records_a_refusal_rather_than_a_decision() {
        let adapter = FakeAdapter::new(FakeAdapterConfig {
            respond_permission_error: Some("agent refused the decision".into()),
            keep_open: true,
            ..FakeAdapterConfig::default()
        });
        let (session, _events) = adapter
            .start(SpawnOptions::new("/tmp"))
            .await
            .expect("started");
        let err = session
            .respond_permission("r-1", true, ApprovalScope::Once, None)
            .await
            .expect_err("the configured refusal must reject");
        assert_eq!(err.to_string(), "agent refused the decision");
        // The TypeScript throws *before* `decisions.push`, so the refused decision is not one.
        assert!(adapter.decisions().is_empty(), "{:?}", adapter.decisions());
        assert!(matches!(
            adapter.observations().last(),
            Some(FakeObservation::DecisionRefused { request_id, error, .. })
                if request_id == "r-1" && error == "agent refused the decision"
        ));
    }

    #[tokio::test]
    async fn inputs_and_decisions_land_in_the_observation_file_in_one_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let observations = dir.path().join("nested").join("obs.jsonl");
        let config = write_config(
            dir.path(),
            json!({
                "scripted": [{ "kind": "assistant_text", "data": { "text": "pong" } }],
                "keepOpen": true,
                "observations": observations,
            }),
        );
        let adapter = FakeAdapter::new(FakeAdapterConfig::load(&config).expect("loaded"));
        // Loading created the file, so "no records yet" is readable rather than a missing path.
        assert_eq!(
            FakeObservation::read(&observations).expect("readable"),
            vec![]
        );

        let (session, _events) = adapter
            .start(SpawnOptions::new("/work"))
            .await
            .expect("started");
        session.send("hello").await.expect("sent");
        session
            .respond_permission(
                "r-1",
                true,
                ApprovalScope::Once,
                Some(&ApprovalDecider {
                    user_id: "u1".into(),
                    name: "Ada".into(),
                }),
            )
            .await
            .expect("decided");
        session.send("again").await.expect("sent");
        session.stop().await.expect("stopped");

        let records = FakeObservation::read(&observations).expect("readable");
        assert_eq!(
            records,
            vec![
                FakeObservation::Start {
                    seq: 1,
                    cwd: "/work".into(),
                    cols: None,
                    rows: None
                },
                FakeObservation::Sent {
                    seq: 2,
                    text: "hello".into()
                },
                FakeObservation::Decision {
                    seq: 3,
                    request_id: "r-1".into(),
                    decision: "allow".into(),
                    scope: "once".into(),
                    by: Some(ObservedDecider {
                        user_id: "u1".into(),
                        name: "Ada".into()
                    }),
                },
                FakeObservation::Sent {
                    seq: 4,
                    text: "again".into()
                },
                FakeObservation::Stop { seq: 5 },
            ]
        );
        // The file and the in-process view are the same list, which is what lets a Rust test and a
        // TypeScript one assert the same thing.
        assert_eq!(adapter.observations(), records);
        assert_eq!(
            adapter.sent(),
            vec!["hello".to_string(), "again".to_string()]
        );
    }

    #[test]
    fn a_half_written_final_record_is_not_returned_and_does_not_fail_the_read() {
        // The polling race, reproduced by hand: the daemon is one `write` into a record and the
        // harness reads. Both halves matter — the partial line must not appear as a record, and it
        // must not take the complete ones down with it.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("obs.jsonl");
        let complete = serde_json::to_string(&FakeObservation::Sent {
            seq: 1,
            text: "hi".into(),
        })
        .unwrap();
        // A partial line cut mid-way through a multi-byte character, which is what makes reading
        // this file as a `String` a coin flip.
        let mut bytes =
            format!("{complete}\n{{\"type\":\"sent\",\"seq\":2,\"text\":\"caf").into_bytes();
        bytes.extend_from_slice(&"é".as_bytes()[..1]);
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(
            FakeObservation::read(&path).expect("a partial trailing record must not fail the read"),
            vec![FakeObservation::Sent {
                seq: 1,
                text: "hi".into()
            }]
        );
        // A file with no complete record yet is empty, not an error.
        std::fs::write(&path, b"{\"type\":\"sen").unwrap();
        assert_eq!(FakeObservation::read(&path).expect("readable"), vec![]);
    }

    #[test]
    fn an_observations_path_that_is_someone_elses_file_is_refused_rather_than_emptied() {
        // The destructive typo: `observations` pointed at a source file, or at the config itself.
        // Emptying it is the one irreversible thing this type does.
        let dir = tempfile::tempdir().unwrap();
        let victim = dir.path().join("main.rs");
        std::fs::write(&victim, "fn main() {}\n").unwrap();
        let config = write_config(dir.path(), json!({ "observations": victim }));
        let err =
            FakeAdapterConfig::load(&config).expect_err("an existing foreign file must be refused");
        assert!(err.contains("refusing to empty"), "{err}");
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "fn main() {}\n");

        // …and a file that *is* an observation log is emptied without complaint, because that is a
        // re-run against the same path.
        let ours = dir.path().join("obs.jsonl");
        std::fs::write(
            &ours,
            format!(
                "{}\n",
                serde_json::to_string(&FakeObservation::Stop { seq: 9 }).unwrap()
            ),
        )
        .unwrap();
        let config = write_config(dir.path(), json!({ "observations": ours }));
        FakeAdapterConfig::load(&config).expect("an observation file may be re-emptied");
        assert_eq!(std::fs::read(&ours).unwrap(), b"");
    }

    #[test]
    fn a_config_key_that_is_not_one_is_refused_rather_than_ignored() {
        let dir = tempfile::tempdir().unwrap();
        // The exact typo the strictness is for: `keep_open` where `keepOpen` was meant.
        let path = write_config(dir.path(), json!({ "scripted": [], "keep_open": true }));
        let err = FakeAdapterConfig::load(&path).expect_err("an unknown key must be refused");
        assert!(err.contains("keep_open"), "{err}");
    }

    #[test]
    fn an_event_kind_this_protocol_does_not_have_is_refused_at_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_config(dir.path(), json!({ "scripted": [{ "kind": "vibes" }] }));
        let err = FakeAdapterConfig::load(&path).expect_err("an unknown kind must be refused");
        assert!(err.contains("not a valid fake-adapter config"), "{err}");
    }

    #[test]
    fn a_config_path_that_does_not_exist_names_itself_in_the_refusal() {
        let err = FakeAdapterConfig::load(Path::new("/no/such/fake.json"))
            .expect_err("a missing config must be refused");
        assert!(err.contains(FAKE_ADAPTER_ENV), "{err}");
    }

    #[test]
    fn the_registered_id_and_vendor_follow_the_config() {
        let claude = FakeAdapter::new(FakeAdapterConfig::default());
        assert_eq!(claude.id(), "claude");
        assert_eq!(claude.vendor(), Vendor::Claude);
        let codex = FakeAdapter::new(FakeAdapterConfig {
            vendor: Some(Vendor::Codex),
            ..Default::default()
        });
        assert_eq!(codex.id(), "codex-app-server");
        assert_eq!(codex.vendor(), Vendor::Codex);
        // `sdk` on both, because neither asked for a terminal: see `capabilities`.
        assert_eq!(codex.capabilities().mode, Some(SessionMode::Sdk));
    }

    /// The three facts a `pty` fake has to get right *together*, and the reason they are one test:
    /// each is satisfiable by getting another wrong. Claiming the mode without a channel is the
    /// defect the `sdk`-only default existed to prevent; taking the `sdk` id while claiming `pty`
    /// would leave the real `claude-pty` reachable and shadow the wrong driver.
    #[tokio::test]
    async fn a_pty_fake_takes_the_pty_id_claims_the_mode_and_has_a_channel_behind_it() {
        let adapter = FakeAdapter::new(FakeAdapterConfig {
            pty: Some(FakePtyConfig {
                output: "claude> ready\r\n".into(),
                pid: Some(4242),
            }),
            keep_open: true,
            ..Default::default()
        });
        assert_eq!(adapter.id(), "claude-pty");
        assert_eq!(adapter.capabilities().mode, Some(SessionMode::Pty));
        // The real `ClaudePtyAdapter`'s declaration, not a convenient one: the TUI owns its prompt.
        assert!(!adapter.capabilities().interactive_approvals);

        let opts = SpawnOptions {
            cols: Some(120),
            rows: Some(40),
            ..SpawnOptions::new("/work")
        };
        let (session, _events) = adapter.start(opts).await.expect("started");
        let channel = session.pty().expect("a pty binding must have a channel");
        assert_eq!((channel.cols(), channel.rows()), (120, 40));
        assert_eq!(channel.pid(), 4242);
        // The geometry the adapter was *asked* for is observable, which is a different claim from
        // the geometry it reports: a request that lost `cols` on the way would still produce a
        // channel with a plausible default.
        assert_eq!(
            adapter.observations(),
            vec![FakeObservation::Start {
                seq: 1,
                cwd: "/work".into(),
                cols: Some(120),
                rows: Some(40)
            }]
        );
        // Read live, never cached — a viewer that captured the size at open letterboxes every later
        // frame against a geometry the child no longer has.
        assert!(channel.resize(80, 24));
        assert_eq!((channel.cols(), channel.rows()), (80, 24));
    }

    /// The two properties that replaced a `setTimeout`, and they are one decision: the first bytes
    /// are **held for whoever subscribes**, and a dropped subscription stops receiving.
    ///
    /// Without the first, the fixture is a race the daemon wins on a fast machine and loses on a
    /// slow one — the terminal comes up blank and no assertion can say why. Without the second, a
    /// rebind's detached bridge keeps being handed bytes it no longer owns.
    #[tokio::test]
    async fn the_first_bytes_wait_for_a_listener_and_a_dropped_subscription_stops_receiving() {
        use crate::types::PtyChannel as _;

        let adapter = FakeAdapter::new(FakeAdapterConfig {
            pty: Some(FakePtyConfig {
                output: "first".into(),
                pid: None,
            }),
            keep_open: true,
            ..Default::default()
        });
        let (session, _events) = adapter
            .start(SpawnOptions::new("/work"))
            .await
            .expect("started");
        let channel = session.pty().expect("a channel");

        // Subscribed *after* `start` returned, which is when the daemon does it — and the bytes
        // produced before that arrive anyway.
        let heard = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&heard);
        // `_subscription` rather than `let _ =`: the underscore is load-bearing, not cosmetic.
        // `Subscription` is a drop guard, so `let _ = ...` would unsubscribe on the spot, whereas a
        // named binding lives to the end of the scope. Today's replay lands *inside* `on_data`, so
        // this one call site would survive the wrong spelling — the first `emit` anyone adds below
        // it would not, and would fail as a silently empty `heard` rather than as a compile error.
        let _subscription = channel.on_data(Box::new(move |chunk: &[u8]| {
            sink.lock()
                .unwrap()
                .push(String::from_utf8_lossy(chunk).into_owned());
        }));
        assert_eq!(
            &*heard.lock().unwrap(),
            &["first".to_string()],
            "the first bytes were dropped"
        );

        // A second channel, so `emit` is reachable: the trait has no way to make a terminal speak,
        // which is the point of it. The rules under test are the channel's, not the adapter's.
        let direct = FakePtyChannel {
            size: Mutex::new((80, 24)),
            pid: 1,
            written: Mutex::new(Vec::new()),
            listeners: Arc::new(Mutex::new(std::collections::BTreeMap::new())),
            next_listener: Mutex::new(0),
            pending: Mutex::new(Vec::new()),
        };
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&seen);
        let live = direct.on_data(Box::new(move |chunk: &[u8]| {
            sink.lock()
                .unwrap()
                .push(String::from_utf8_lossy(chunk).into_owned());
        }));
        direct.emit(b"while listening");
        drop(live);
        direct.emit(b"after unsubscribing");
        assert_eq!(
            &*seen.lock().unwrap(),
            &["while listening".to_string()],
            "a dropped subscription kept receiving"
        );
        // ...and the bytes nobody heard are held rather than lost, which is the same rule as above.
        let sink = Arc::clone(&seen);
        let _next = direct.on_data(Box::new(move |chunk: &[u8]| {
            sink.lock()
                .unwrap()
                .push(String::from_utf8_lossy(chunk).into_owned());
        }));
        assert_eq!(
            &*seen.lock().unwrap(),
            &[
                "while listening".to_string(),
                "after unsubscribing".to_string()
            ]
        );

        // The unused-field warning `written` would otherwise carry: writing is what a client does.
        direct.write(b"typed");
        assert_eq!(&*direct.written.lock().unwrap(), b"typed");
    }

    /// A fake that shadows nothing is not a double. Refused when the config is *loaded*, so the
    /// message names the file rather than surfacing as a daemon with a `(vendor, mode)` pair the
    /// shipping one does not have.
    #[test]
    fn a_pty_fake_for_a_vendor_with_no_pty_driver_is_refused_at_load() {
        let dir = std::env::temp_dir().join(format!("cadre-fake-nopty-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = write_config(&dir, json!({ "vendor": "codex", "pty": { "output": "x" } }));
        let error = FakeAdapterConfig::load(&path).expect_err("codex has no pty driver");
        assert!(error.contains("no Codex/Pty driver"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn session_scoped_approvals_are_claimed_only_when_the_config_says_so() {
        let quiet = FakeAdapter::new(FakeAdapterConfig::default());
        let (session, _events) = quiet
            .start(SpawnOptions::new("/tmp"))
            .await
            .expect("started");
        assert!(!session.session_scoped_approvals());
        let claiming = FakeAdapter::new(FakeAdapterConfig {
            session_scoped_approvals: true,
            ..Default::default()
        });
        let (session, _events) = claiming
            .start(SpawnOptions::new("/tmp"))
            .await
            .expect("started");
        assert!(session.session_scoped_approvals());
    }
}
